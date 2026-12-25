import OmfpAddress
import SwiftUI

/// The field for an address or a pairing link.
struct AddServer: View {
    let add: (ServerLink) -> Void
    @State private var text = ""
    @State private var problem: String?

    var body: some View {
        Section {
            TextField("omfp.example.com", text: $text)
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.go)
                .onSubmit(connect)
                .accessibilityIdentifier("address")
            Button("Add server", action: connect).accessibilityIdentifier("connect")
        } header: {
            Text("Pairing link or address of an omfp")
        } footer: {
            if let problem {
                Text(problem).foregroundStyle(.red).accessibilityIdentifier("problem")
            } else {
                Text("Run “omfp pair” on the server and paste the link it prints. The link works once.")
            }
        }
    }

    private func connect() {
        do throws(ServerAddress.Problem) {
            add(try ServerLink(typed: text))
            text = ""
            problem = nil
        } catch {
            problem = switch error {
            case .empty: "Enter the link or address first."
            case .notAnAddress: "That is not a web address. It looks like omfp.example.com."
            case .notSecure: "This app only connects over https, so nobody on the way can read your chats."
            case .holdsCredentials: "Leave the name and password out of the address."
            case .brokenLink: "Part of this pairing link is missing. Copy the whole link again."
            }
        }
    }
}

struct ServersForm: View {
    let fleet: Fleet
    @Environment(\.dismiss) private var dismiss
    @State private var leaving: SavedServer?
    @State private var removing: String?
    @State private var keyStays: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    ForEach(fleet.saved.all) { server in
                        HStack {
                            Button {
                                fleet.bringToFront(server)
                                dismiss()
                            } label: {
                                HStack {
                                    Text(server.address.name).foregroundStyle(Color.primary)
                                    Spacer()
                                    if server.id == fleet.saved.current?.id {
                                        Image(systemName: "checkmark").accessibilityLabel("In front")
                                    }
                                }
                                .contentShape(.rect)
                            }
                            if removing == server.id {
                                ProgressView()
                            } else {
                                Button("Remove \(server.address.name)", systemImage: "trash", role: .destructive) {
                                    leaving = server
                                }
                                .labelStyle(.iconOnly)
                            }
                        }
                        .buttonStyle(.borderless)
                    }
                } footer: {
                    if let keyStays {
                        Text(
                            "\(keyStays) did not confirm that this app’s key is gone. If you paired it, run “omfp pair --list” there and take the key back with “omfp pair --remove”."
                        )
                        .foregroundStyle(.red)
                        .accessibilityIdentifier("key-stays")
                    }
                }
                .disabled(removing != nil)
                AddServer { link in
                    fleet.add(link)
                    dismiss()
                }
            }
            .navigationTitle("Servers")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .confirmationDialog(
                "Remove \(leaving?.address.name ?? "")?", isPresented: .constant(leaving != nil),
                titleVisibility: .visible, presenting: leaving
            ) { server in
                Button("Remove", role: .destructive) {
                    leaving = nil
                    remove(server)
                }
                Button("Cancel", role: .cancel) { leaving = nil }
            } message: { _ in
                Text("Its chats and files stay on the server.")
            }
        }
        .interactiveDismissDisabled(removing != nil)
    }

    private func remove(_ server: SavedServer) {
        removing = server.id
        keyStays = nil
        Task {
            let confirmed = await fleet.remove(server)
            removing = nil
            if !confirmed { keyStays = server.address.name }
        }
    }
}
