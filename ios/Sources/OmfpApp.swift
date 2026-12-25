import SwiftUI

/// omfp on a phone: asks for a server, then shows it. Several servers each keep a window of their own, and work can be
/// started on all of them at once. Who may enter is each server's to say.
@main
struct OmfpApp: App {
    @State private var fleet = Fleet()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            MainScreen(fleet: fleet)
                .onChange(of: phase, initial: true) { _, now in if now == .active { fleet.shown() } }
        }
    }
}
