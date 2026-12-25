import Foundation
import OmfpAddress
import Testing

private func address(_ text: String) throws -> ServerAddress { try ServerAddress(typed: text) }

@Test func aPairingLinkKeepsItsCodeApartFromTheAddress() throws {
    let code = String(repeating: "aB3_-", count: 8)
    let link = try ServerLink(typed: " https://omfp.example:8443/#pair=\(code)\n")
    #expect(link.code == code)
    #expect(link.address.origin.absoluteString == "https://omfp.example:8443/")
    #expect(link.address.name == "omfp.example:8443")
    #expect(link.address.pairing(code).absoluteString == "https://omfp.example:8443/#pair=\(code)")
    let signedIn = try #require(link.address.page(returned: URL(string: "omfp:///callback?code=1")!))
    #expect(link.address.pairing(code, at: signedIn).absoluteString
        == "https://omfp.example:8443/callback?code=1#pair=\(code)")
}

@Test func anAddressIsALinkWithoutACode() throws {
    #expect(try ServerLink(typed: "omfp.example").code == nil)
    #expect(try ServerLink(typed: "omfp.example/#thread=1").code == nil)
    #expect(throws: ServerAddress.Problem.brokenLink) { try ServerLink(typed: "https://omfp.example/#pair=abc") }
    #expect(throws: ServerAddress.Problem.notSecure) { try ServerLink(typed: "http://omfp.example/#pair=abc") }
}

@Test func theFormerAddressStaysWhereItsSignInIs() throws {
    let kept = SavedServers(stored: nil, former: "omfp.example")
    #expect(kept.current == SavedServer(address: try address("omfp.example"), store: nil))
    #expect(SavedServers(stored: nil, former: nil).current == nil)
    #expect(SavedServers(stored: nil, former: "").all.isEmpty)
    // Once stored, the former address no longer counts: a removed server stays removed.
    var emptied = kept
    emptied.remove("https://omfp.example/")
    #expect(SavedServers(stored: emptied.stored, former: "omfp.example").all.isEmpty)
}

@Test func serversAreKeptOnceAndOneIsInFront() throws {
    let one = UUID(), two = UUID()
    var servers = SavedServers(stored: nil, former: nil)
    servers.add(try address("a.example"), store: one)
    servers.add(try address("b.example"), store: two)
    #expect(servers.current?.id == "https://b.example/")
    #expect(servers.add(try address("https://A.example/x"), store: UUID()).store == one)
    #expect(servers.all.count == 2)
    #expect(servers.current?.id == "https://a.example/")
    #expect(SavedServers(stored: servers.stored, former: nil) == servers)

    servers.bringToFront("https://nowhere.example/")
    #expect(servers.current?.id == "https://a.example/")
    servers.remove("https://a.example/")
    #expect(servers.current?.id == "https://b.example/")
}

@Test func whatIsStoredIsCheckedAgain() {
    let stored = #"{"servers":[{"origin":"http://evil.example/"},{"origin":"https://a.example/"},{"origin":"a.example"}]}"#
    #expect(SavedServers(stored: stored, former: nil).all.map(\.id) == ["https://a.example/"])
}

@Test func aPageOnlyOpensForms() {
    #expect(PageRequest(json: Data(#"{"kind":"servers"}"#.utf8)) == .servers)
    #expect(PageRequest(json: Data(#"{"kind":"work"}"#.utf8)) == .work(WorkSource()))
    let chat = PageRequest(json: Data(#"{"kind":"work","thread":{"id":"t","title":"Plan"},"project":"atlas"}"#.utf8))
    guard case .work(let source) = chat else { Issue.record("no work"); return }
    #expect(source.thread?.title == "Plan" && source.project == "atlas")
    for other in [#"{"kind":"start"}"#, "[]", "", #"{"kind":"work","thread":{"id":1}}"#] {
        #expect(PageRequest(json: Data(other.utf8)) == nil, "\(other)")
    }
}

@Test func onlyAFailedStartIsAskedAgain() throws {
    func result(_ text: String) throws -> StartResult { try JSONDecoder().decode(StartResult.self, from: Data(text.utf8)) }
    #expect(try result(#"{"kind":"started","threadId":"t"}"#) == .started(threadId: "t"))
    #expect(try result(#"{"kind":"failed","why":"no"}"#).mayAskAgain)
    #expect(try !result(#"{"kind":"unknown"}"#).mayAskAgain)
    #expect(try !result(#"{"kind":"something newer"}"#).mayAskAgain)
}
