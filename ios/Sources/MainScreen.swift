import OmfpAddress
import SwiftUI

/// The whole app: a field for the first server, then the servers' windows.
struct MainScreen: View {
    @Bindable var fleet: Fleet

    var body: some View {
        Group {
            if let front = fleet.front {
                VStack(spacing: 0) {
                    if fleet.saved.all.count > 1 { Switcher(fleet: fleet, front: front) }
                    // The windows behind stay in place, so that coming back to one shows it as it was.
                    ZStack {
                        ForEach(fleet.saved.all) { server in
                            if let window = fleet.windows[server.id] {
                                ServerScreen(window: window) { fleet.form = .servers }
                                    .id(ObjectIdentifier(window))
                                    .opacity(window.isFront ? 1 : 0)
                                    .allowsHitTesting(window.isFront)
                                    .accessibilityHidden(!window.isFront)
                            }
                        }
                    }
                }
                .background { Color(uiColor: front.background).ignoresSafeArea() }
            } else {
                NavigationStack {
                    Form { AddServer(add: fleet.add) }.navigationTitle("OMFP")
                }
            }
        }
        .sheet(item: $fleet.form) { form in
            switch form {
            case .servers: ServersForm(fleet: fleet)
            case .work(let work): WorkScreen(work: work)
            }
        }
    }
}

/// The name of the server in front; pressed, the others.
struct Switcher: View {
    let fleet: Fleet
    let front: ServerWindow

    var body: some View {
        Menu {
            ForEach(fleet.saved.all) { server in
                Button {
                    fleet.bringToFront(server)
                } label: {
                    if server.id == front.server.id {
                        Label(server.address.name, systemImage: "checkmark")
                    } else {
                        Text(server.address.name)
                    }
                }
            }
            Divider()
            Button("Start work", systemImage: "play") {
                fleet.form = .work(WorkForm(fleet: fleet, from: front, source: WorkSource()))
            }
            Button("Servers", systemImage: "server.rack") { fleet.form = .servers }
        } label: {
            HStack(spacing: 4) {
                Text(front.server.address.name).lineLimit(1).truncationMode(.middle)
                Image(systemName: "chevron.down").imageScale(.small)
            }
            .font(.footnote.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: 44)
            .contentShape(.rect)
        }
        .accessibilityIdentifier("switcher")
    }
}

struct ServerScreen: View {
    let window: ServerWindow
    let showServers: () -> Void

    var body: some View {
        ZStack {
            WebView(view: window.view)
            if let problem = window.problem {
                ContentUnavailableView {
                    Label(problem.title, systemImage: problem.icon)
                } description: {
                    Text(problem.detail)
                } actions: {
                    Button(problem.action) { window.recover() }
                        .buttonStyle(.borderedProminent)
                        .accessibilityIdentifier("recover")
                    Button("Servers", action: showServers)
                }
                .background(.background)
            }
        }
    }
}

struct WebView: UIViewRepresentable {
    let view: UIView
    func makeUIView(context: Context) -> UIView { view }
    func updateUIView(_: UIView, context: Context) {}
}
