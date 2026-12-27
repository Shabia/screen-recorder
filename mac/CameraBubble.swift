// A round camera window that floats above every app, on every desktop, so you can
// see where your face is while you switch windows. Started and stopped by the server.
import AppKit
@preconcurrency import AVFoundation

struct Settings: Decodable, Equatable {
    var show: Bool
    var size: Double // share of the screen height
    var mirror: Bool
    var camera: String
}

final class BubbleView: NSView {
    let content = CALayer()
    let ring = CALayer()
    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        content.masksToBounds = true
        content.backgroundColor = NSColor(red: 0.06, green: 0.14, blue: 0.23, alpha: 1).cgColor
        ring.borderColor = NSColor.white.cgColor
        ring.borderWidth = 3
        layer?.addSublayer(content)
        layer?.addSublayer(ring)
        setAccessibilityLabel("Your camera. Drag to move it.")
        toolTip = "Drag to move"
    }
    required init?(coder: NSCoder) { nil }
    override var mouseDownCanMoveWindow: Bool { true }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .openHand) }
    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for part in [content, ring] {
            part.frame = bounds
            part.cornerRadius = bounds.width / 2
        }
        content.sublayers?.forEach { $0.frame = content.bounds }
        CATransaction.commit()
    }
}

@MainActor
final class Bubble: NSObject, NSApplicationDelegate {
    let port = CommandLine.arguments.dropFirst().first ?? "4747"
    let token = CommandLine.arguments.dropFirst(2).first ?? "" // tells this circle apart from an older one
    let testing = CommandLine.arguments.contains("--test") // a plain colour instead of the camera
    let view = BubbleView(frame: .zero)
    var panel: NSPanel!
    var settings: Settings?
    var session: AVCaptureSession?
    var preview: AVCaptureVideoPreviewLayer?
    var status = "starting"
    var misses = 0

    func applicationDidFinishLaunching(_ note: Notification) {
        panel = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .screenSaver
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.isMovableByWindowBackground = true
        panel.hidesOnDeactivate = false
        panel.contentView = view
        Task { await run() }
    }

    /// Ask the server a few times a second what to show. Quit when told to, or when the server has gone.
    func run() async {
        while true {
            if let next = await poll() {
                misses = 0
                if !next.show { NSApp.terminate(nil) }
                if next != settings {
                    let old = settings
                    settings = next
                    // Not awaited: checking in must go on while macOS asks about the camera.
                    Task { await apply(next, replacing: old) }
                }
            } else {
                misses += 1
                if misses > 10 { NSApp.terminate(nil) }
            }
            try? await Task.sleep(nanoseconds: 250_000_000)
        }
    }
    func poll() async -> Settings? {
        var request = URLRequest(url: URL(string: "http://localhost:\(port)/api/overlay/poll")!, timeoutInterval: 2)
        request.httpMethod = "POST"
        request.setValue("1", forHTTPHeaderField: "X-Screen-Recorder")
        request.httpBody = try? JSONEncoder().encode(["status": status, "token": token])
        guard let (data, _) = try? await URLSession.shared.data(for: request) else { return nil }
        return try? JSONDecoder().decode(Settings.self, from: data)
    }

    func apply(_ next: Settings, replacing old: Settings?) async {
        if old?.camera != next.camera { await startCamera(named: next.camera) }
        guard let now = settings else { return } // may have changed while the camera started
        if let link = preview?.connection, link.isVideoMirroringSupported {
            link.automaticallyAdjustsVideoMirroring = false
            link.isVideoMirrored = now.mirror
        }
        guard status == "running" else { panel.orderOut(nil); return }
        place(size: now.size, first: !panel.isVisible)
        panel.orderFrontRegardless()
    }

    func place(size: Double, first: Bool) {
        guard let screen = (first ? nil : panel.screen) ?? NSScreen.main else { return }
        let area = screen.visibleFrame
        let d = (screen.frame.height * min(max(size, 0.1), 0.6)).rounded()
        var middle = NSPoint(x: area.minX + d / 2 + 28, y: area.minY + d / 2 + 28)
        if !first { middle = NSPoint(x: panel.frame.midX, y: panel.frame.midY) }
        let x = min(max(middle.x - d / 2, area.minX), area.maxX - d)
        let y = min(max(middle.y - d / 2, area.minY), area.maxY - d)
        panel.setFrame(NSRect(x: x, y: y, width: d, height: d), display: true)
        view.needsLayout = true
        view.layoutSubtreeIfNeeded()
        panel.invalidateShadow()
    }

    func startCamera(named name: String) async {
        preview?.removeFromSuperlayer()
        preview = nil
        if let old = session { DispatchQueue.global().async { old.stopRunning() } }
        session = nil
        if testing {
            view.content.backgroundColor = NSColor(red: 1, green: 0, blue: 0.8, alpha: 1).cgColor
            status = "running"
            return
        }
        if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined {
            status = "asking"
            _ = await poll() // let the page explain the question macOS is about to ask
        }
        guard await AVCaptureDevice.requestAccess(for: .video) else { status = "denied"; return }
        let found = AVCaptureDevice.DiscoverySession(deviceTypes: [.builtInWideAngleCamera, .external, .continuityCamera, .deskViewCamera], mediaType: .video, position: .unspecified).devices
        // Chrome adds an id in brackets to some camera names, so match on the start.
        guard let device = found.first(where: { !name.isEmpty && name.hasPrefix($0.localizedName) }) ?? AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device) else { status = "missing"; return }
        let capture = AVCaptureSession()
        capture.sessionPreset = .high
        guard capture.canAddInput(input) else { status = "missing"; return }
        capture.addInput(input)
        let layer = AVCaptureVideoPreviewLayer(session: capture)
        layer.videoGravity = .resizeAspectFill
        view.content.addSublayer(layer)
        layer.frame = view.content.bounds
        preview = layer
        session = capture
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            DispatchQueue.global(qos: .userInitiated).async { capture.startRunning(); done.resume() }
        }
        status = "running"
    }
}

@main
struct Main {
    @MainActor static func main() {
        let app = NSApplication.shared
        let bubble = Bubble()
        app.setActivationPolicy(.accessory)
        app.delegate = bubble
        withExtendedLifetime(bubble) { app.run() }
    }
}
