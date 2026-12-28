import Foundation
import OmfpAddress
import Testing

private let server = try! ServerAddress(typed: "omfp.example")

@Test func aPlaceIsWhatOmfpPostsAndNothingElse() {
    #expect(Place(message: ["thread": "01K"]) == .thread("01K"))
    #expect(Place(message: ["workspace": "01W"]) == .workspace("01W"))
    let wrong: [Any] = [
        "01K", 1, [String: Any](), ["thread": ""], ["thread": 1], ["view": "x"], ["thread": "a", "workspace": "b"],
        ["thread": String(repeating: "x", count: 257)],
    ]
    for message in wrong { #expect(Place(message: message) == nil, "\(message)") }
}

@Test(arguments: [Place.thread("01K"), .workspace("a b&c=d#é/?%"), .thread("token=x")])
func aWindowOpensOnItsPlaceAndALinkToItNamesIt(place: Place) throws {
    let page = server.page(at: server.at(place))
    #expect(server.holds(page))
    #expect(server.place(opened: page) == place)
    // It cannot add a parameter of its own, such as a token.
    #expect(try #require(page.fragment(percentEncoded: true)).filter { $0 == "=" || $0 == "&" }.count == 1)
}

@Test func aPlaceOnAnotherServerOpensThePlainPage() throws {
    let other = try ServerAddress(typed: "other.example").at(.thread("01K"))
    #expect(server.page(at: other) == server.origin)
    #expect(server.page(at: nil) == server.origin)
}

@Test(arguments: [
    "https://omfp.example/", "https://omfp.example/#", "https://omfp.example/#view=x",
    "https://omfp.example/#thread=", "https://omfp.example/#thread=a&token=b", "https://omfp.example/app/a/b#thread=a",
    "https://omfp.example/?x=1#thread=a", "https://evil.example/#thread=a",
])
func otherLinksNameNoPlace(link: String) throws {
    #expect(server.place(opened: try #require(URL(string: link))) == nil)
}

// spec: UI-2149, UI-2145
@Test(arguments: ["a-1798460833551-0", "u-x-1", "u-0-0", "a-9007199254740991-4294967295"])
func aNewWindowKeepsTheSpecificMessage(anchor: String) throws {
    let address = server.origin.absoluteString + "#thread=01K&message=" + anchor
    let url = try #require(URL(string: address))
    let place = try #require(server.place(opened: url))
    #expect(place != .thread("01K"))
    let data = try JSONEncoder().encode(server.at(place))
    let kept = try JSONDecoder().decode(WindowPlace.self, from: data)
    #expect(server.page(at: kept) == url)
    let bad = String(decoding: data, as: UTF8.self).replacingOccurrences(of: anchor, with: "u-bad-2")
    #expect(throws: DecodingError.self) { try JSONDecoder().decode(WindowPlace.self, from: Data(bad.utf8)) }
    #expect(Place(message: ["thread": "01K", "message": anchor]) == nil)
    let other = try ServerAddress(typed: "other.example")
    #expect(other.page(at: kept) == other.origin)
}

// spec: UI-2149
@Test(arguments: [
    "workspace=01K&message=a-0-0", "thread=&message=u-7-0", "thread=01K&message=",
    "thread=01K&message=a-0-0&token=x", "thread=01K&message=a-0-0&message=u-x-2",
    "thread=01K&message=t-1-0", "thread=01K&message=a-01-0", "thread=01K&message=u-1-00",
    "thread=01K&message=u-9007199254740992-0", "thread=01K&message=a-7-4294967296",
])
func aBrokenMessageLinkNeverOpensTheWholeThread(fragment: String) throws {
    let url = try #require(URL(string: server.origin.absoluteString + "#" + fragment))
    #expect(server.place(opened: url) == nil)
}

@Test func twoWindowsAtOneChatAreTwo() {
    let first = server.at(.thread("01K"))
    #expect(server.at(.thread("01K")) != first)
    #expect(server.at(.thread("01K"), window: first.window) == first)
}

@Test func aKeptPlaceSurvivesTheSystem() throws {
    let kept = server.at(.workspace("a b"))
    #expect(try JSONDecoder().decode(WindowPlace.self, from: JSONEncoder().encode(kept)) == kept)
}
