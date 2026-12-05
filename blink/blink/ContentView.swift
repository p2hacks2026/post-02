import SwiftUI
#if os(macOS)
import AVFoundation
#endif

struct ContentView: View {
    #if os(macOS)
    @State private var capture: CameraCapture?
    @State private var frameCount = 0
    @State private var status = "停止中"
    @State private var isChanging = false

    var body: some View {
        VStack(spacing: 16) {
            Text("カメラ動作確認")
                .font(.title2)
            ZStack {
                Color.black
                if let capture, status == "計測中" {
                    CameraPreview(capture: capture)
                } else {
                    Text("開始するとカメラ映像が表示されます")
                        .foregroundStyle(.white)
                }
            }
            .aspectRatio(4.0 / 3.0, contentMode: .fit)
            .frame(maxWidth: 640)
            .clipShape(.rect(cornerRadius: 12))
            Text(status)
            Text("受信フレーム数：\(frameCount)")
                .monospacedDigit()
            HStack {
                Button("開始", action: start)
                    .disabled(capture != nil || isChanging)
                Button("停止", action: stop)
                    .disabled(capture == nil || isChanging)
            }
        }
        .padding(24)
        .frame(minWidth: 340, minHeight: 180)
        .onDisappear(perform: stop)
    }

    private func start() {
        isChanging = true
        status = "カメラの許可を確認中"
        Task {
            defer { isChanging = false }
            guard await AVCaptureDevice.requestAccess(for: .video) else {
                status = "システム設定でカメラを許可してください"
                return
            }

            frameCount = 0
            let camera = CameraCapture { count in
                Task { @MainActor in frameCount = count }
            }
            capture = camera
            status = "カメラを起動中"
            let started = await camera.start()
            guard capture === camera else { return }
            status = started ? "計測中" : "カメラを開始できませんでした"
            if !started { capture = nil }
        }
    }

    private func stop() {
        guard let camera = capture else { return }
        capture = nil
        isChanging = true
        Task {
            await camera.stop()
            status = "停止中"
            isChanging = false
        }
    }
    #else
    var body: some View {
        Text("カメラの動作確認はMacで実行してください")
            .padding()
    }
    #endif
}

#if os(macOS)
private struct CameraPreview: NSViewRepresentable {
    let capture: CameraCapture

    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        let layer = AVCaptureVideoPreviewLayer()
        layer.videoGravity = .resizeAspect
        view.wantsLayer = true
        view.layer = layer
        capture.connectPreview(layer)
        if let connection = layer.connection, connection.isVideoMirroringSupported {
            connection.automaticallyAdjustsVideoMirroring = false
            connection.isVideoMirrored = true
        }
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {}

    static func dismantleNSView(_ nsView: NSView, coordinator: Void) {
        (nsView.layer as? AVCaptureVideoPreviewLayer)?.session = nil
    }
}
#endif

#Preview {
    ContentView()
}

