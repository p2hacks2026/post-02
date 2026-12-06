// Macのカメラ映像を表示し、まぶたの輪郭点を映像に重ねて描画する。

#if os(macOS)
import AppKit
import AVFoundation
import QuartzCore
import SwiftUI

struct CameraPreview: NSViewRepresentable {
    let capture: CameraCapture
    let eyeContours: [[CGPoint]]

    func makeNSView(context: Context) -> CameraPreviewView {
        let view = CameraPreviewView()
        capture.connectPreview(view.previewLayer)
        if let connection = view.previewLayer.connection, connection.isVideoMirroringSupported {
            connection.automaticallyAdjustsVideoMirroring = false
            connection.isVideoMirrored = true
        }
        return view
    }

    func updateNSView(_ view: CameraPreviewView, context: Context) {
        view.eyeContours = eyeContours
    }

    static func dismantleNSView(_ view: CameraPreviewView, coordinator: Void) {
        view.previewLayer.session = nil
    }
}

final class CameraPreviewView: NSView {
    let previewLayer = AVCaptureVideoPreviewLayer()
    private let outlineLayer = CAShapeLayer()

    var eyeContours: [[CGPoint]] = [] {
        didSet { drawContours() }
    }

    init() {
        super.init(frame: .zero)
        wantsLayer = true
        layer = previewLayer
        previewLayer.videoGravity = .resizeAspect
        outlineLayer.fillColor = nil
        outlineLayer.strokeColor = NSColor.systemGreen.cgColor
        outlineLayer.lineWidth = 2
        previewLayer.addSublayer(outlineLayer)
    }

    required init?(coder: NSCoder) { nil }

    override func layout() {
        super.layout()
        drawContours()
    }

    private func drawContours() {
        let path = CGMutablePath()
        for contour in eyeContours {
            let points = contour.map { previewLayer.layerPointConverted(fromCaptureDevicePoint: $0) }
            guard let first = points.first else { continue }
            path.move(to: first)
            for point in points.dropFirst() {
                path.addLine(to: point)
            }
            path.closeSubpath()
        }

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        outlineLayer.frame = previewLayer.bounds
        outlineLayer.path = path
        CATransaction.commit()
    }
}
#endif
