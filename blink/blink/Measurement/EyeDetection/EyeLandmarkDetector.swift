#if os(macOS)
import CoreGraphics
import CoreMedia
import Vision

// 1回の計測につき1インスタンスを作り、カメラの直列キューからのみ呼ぶ。
nonisolated final class EyeLandmarkDetector: @unchecked Sendable {
    private let landmarksRequest = VNDetectFaceLandmarksRequest()

    func contours(in sampleBuffer: CMSampleBuffer) -> [[CGPoint]] {
        let handler = VNImageRequestHandler(cmSampleBuffer: sampleBuffer, orientation: .up)
        do {
            try handler.perform([landmarksRequest])
        } catch {
            return []
        }

        guard let face = landmarksRequest.results?.max(by: {
            $0.boundingBox.width * $0.boundingBox.height < $1.boundingBox.width * $1.boundingBox.height
        }), let landmarks = face.landmarks else { return [] }

        let box = face.boundingBox
        return [landmarks.leftEye, landmarks.rightEye].compactMap { eye in
            guard let eye, eye.pointCount >= 3 else { return nil }
            return eye.normalizedPoints.map { point in
                // Visionの顔内・左下原点の座標を、画像全体の左上原点の座標に変換する。
                CGPoint(x: box.minX + point.x * box.width, y: 1 - (box.minY + point.y * box.height))
            }
        }
    }
}
#endif
