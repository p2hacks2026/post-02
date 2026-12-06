// MacのカメラフレームをローカルのMediaPipeサービスへ渡し、まぶたの座標と瞬きの結果を受け取る。

#if os(macOS)
import CoreGraphics
import CoreImage
import CoreMedia
import Dispatch
import Foundation

nonisolated struct MediaPipeBlinkResult: Decodable, Sendable {
    let hasFace: Bool
    let contours: [[CGPoint]]
    let count: Int
    let interval: Double?
}

nonisolated final class MediaPipeBlinkDetector: Sendable {
    let id = UUID()
    private let context = CIContext()
    private let slot = DispatchSemaphore(value: 1)
    private let url = URL(string: "http://127.0.0.1:18765/analyze")!

    func submit(_ frame: CMSampleBuffer, completion: @escaping @Sendable (MediaPipeBlinkResult?) -> Void) {
        // 処理中なら古いフレームを溜めず、次に届くフレームを待つ。
        guard slot.wait(timeout: .now()) == .success else { return }
        guard let buffer = CMSampleBufferGetImageBuffer(frame) else {
            slot.signal()
            return
        }
        let image = CIImage(cvPixelBuffer: buffer)
        let scale = min(1, 640 / max(image.extent.width, image.extent.height))
        let scaled = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        guard let jpeg = context.jpegRepresentation(of: scaled, colorSpace: CGColorSpaceCreateDeviceRGB()) else {
            slot.signal()
            completion(nil)
            return
        }

        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
        request.httpMethod = "POST"
        request.setValue("image/jpeg", forHTTPHeaderField: "Content-Type")
        request.setValue(id.uuidString, forHTTPHeaderField: "X-Measurement-Session")
        request.httpBody = jpeg

        Task {
            defer { slot.signal() }
            do {
                let (data, response) = try await URLSession.shared.data(for: request)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else {
                    completion(nil)
                    return
                }
                // CGPointのJSON表現は [x, y]。Pythonは左上原点の正規化座標を返す。
                completion(try JSONDecoder().decode(MediaPipeBlinkResult.self, from: data))
            } catch {
                completion(nil)
            }
        }
    }
}
#endif
