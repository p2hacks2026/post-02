// 共有カメラの開始・停止とフレーム取得を担当し、解析側へフレームを渡す。

//
//  CameraCapture.swift
//  blink
//
//  Created by miu on 2026/12/05.
//

#if os(macOS)
import AVFoundation
import Dispatch
import Foundation
import Vision // カメラ映像から顔の位置と大きさを検出する

nonisolated final class CameraCapture: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
    private let queue = DispatchQueue(label: "me-yasume.camera")
    // Session configuration and frame counting run on the capture queue.
    private let session = AVCaptureSession()
    private let onFrameCount: @Sendable (Int) -> Void
    private let onFrame: @Sendable (CMSampleBuffer) -> Void
    private let onFaceWidth: @Sendable (Double?, TimeInterval) -> Void
    private var frameCount = 0

    init(
        onFrameCount: @escaping @Sendable (Int) -> Void,
        onFrame: @escaping @Sendable (CMSampleBuffer) -> Void = { _ in },
        onFaceWidth: @escaping @Sendable (Double?, TimeInterval) -> Void = { _, _ in }
    ) {
        self.onFrameCount = onFrameCount
        self.onFrame = onFrame
        self.onFaceWidth = onFaceWidth
        super.init()
    }

    @MainActor
    func connectPreview(_ layer: AVCaptureVideoPreviewLayer) {
        layer.session = session
    }

    func start() async -> Bool {
        await withCheckedContinuation { continuation in
            queue.async {
                continuation.resume(returning: self.startOnQueue())
            }
        }
    }

    func stop() async {
        await withCheckedContinuation { continuation in
            queue.async {
                self.session.stopRunning()
                self.onFrameCount(self.frameCount)
                continuation.resume()
            }
        }
    }

    private func startOnQueue() -> Bool {
        guard !session.isRunning else { return true }
        if session.inputs.isEmpty {
            guard let device = AVCaptureDevice.default(for: .video),
                  let input = try? AVCaptureDeviceInput(device: device) else { return false }

            let output = AVCaptureVideoDataOutput()
            output.alwaysDiscardsLateVideoFrames = true
            guard session.canAddInput(input) else { return false }
            session.addInput(input)
            guard session.canAddOutput(output) else {
                session.removeInput(input)
                return false
            }
            session.addOutput(output)
            if let connection = output.connection(with: .video), connection.isVideoMirroringSupported {
                connection.automaticallyAdjustsVideoMirroring = false
                connection.isVideoMirrored = false
            }
            output.setSampleBufferDelegate(self, queue: queue)
        }

        frameCount = 0
        session.startRunning()
        return session.isRunning
    }

    func captureOutput(
        _ output: AVCaptureOutput,
        didOutput sampleBuffer: CMSampleBuffer,
        from connection: AVCaptureConnection
    ) {
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        frameCount += 1
        if frameCount == 1 || frameCount.isMultiple(of: 10) {
            onFrameCount(frameCount)
        }

        // 負荷を抑えるため、3フレームに1回だけVisionで顔幅を検出する。
        if frameCount.isMultiple(of: 3) {
            let time = ProcessInfo.processInfo.systemUptime
            let request = VNDetectFaceRectanglesRequest()
            let handler = VNImageRequestHandler(cvPixelBuffer: pixelBuffer, orientation: .up)
            do {
                try handler.perform([request])
                // 複数の顔があれば、一番大きいものを接近判定に使う。
                let faceWidth = request.results?.map { Double($0.boundingBox.width) }.max()
                onFaceWidth(faceWidth, time)
            } catch {
                onFaceWidth(nil, time)
            }
        }

        // 解析はカメラの直列キュー上で行う。映像はこのコールバックに渡す。
        onFrame(sampleBuffer)
    }
}
#endif
