package tech.okashi.omfp.core

import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.fail

/** The same cases as the iOS app's (`ios/Core/Tests`). */
class PlaceTest {
    private val server = server("omfp.example")
    private val first = WindowId.of("00000000-0000-4000-8000-000000000001")!!
    private val second = WindowId.of("00000000-0000-4000-8000-000000000002")!!

    private fun thread(id: String) = Place.of(Place.Kind.Thread, id) ?: fail("no thread $id")

    private fun workspace(id: String) = Place.of(Place.Kind.Workspace, id) ?: fail("no workspace $id")

    // spec: UI-2112
    @Test fun aPlaceIsWhatOmfpPostsAndNothingElse() {
        assertEquals(thread("01K"), Place.fromMessage(buildJsonObject { put("thread", "01K") }))
        assertEquals(workspace("01W"), Place.fromMessage(buildJsonObject { put("workspace", "01W") }))
        val wrong = listOf(
            JsonPrimitive("01K"), JsonPrimitive(1), buildJsonObject { },
            buildJsonObject { put("thread", "") }, buildJsonObject { put("thread", 1) },
            buildJsonObject { put("view", "x") },
            buildJsonObject { put("thread", "a"); put("workspace", "b") },
            buildJsonObject { put("thread", "x".repeat(257)) },
        )
        for (message in wrong) assertNull(Place.fromMessage(message), message.toString())
    }

    // spec: UI-214
    @Test fun aWindowOpensOnItsPlaceAndALinkToItNamesIt() {
        for (place in listOf(thread("01K"), workspace("a b&c=d#é/?%"), thread("token=x"))) {
            val page = url(server.page(server.at(place, first)))
            assertTrue(server.holds(page), page.text)
            assertEquals(place, server.place(opened = page))
            // It cannot add a parameter of its own, such as a token.
            assertEquals(1, page.fragment!!.count { it == '=' || it == '&' }, page.text)
        }
    }

    @Test fun aPlaceOnAnotherServerOpensThePlainPage() {
        val other = server("other.example").at(thread("01K"), first)
        assertEquals(server.origin, server.page(other))
        assertEquals(server.origin, server.page(null))
    }

    @Test fun otherLinksNameNoPlace() {
        for (link in listOf(
            "https://omfp.example/", "https://omfp.example/#", "https://omfp.example/#view=x",
            "https://omfp.example/#thread=", "https://omfp.example/#thread=a&token=b",
            "https://omfp.example/app/a/b#thread=a", "https://omfp.example/?x=1#thread=a",
            "https://evil.example/#thread=a", "https://omfp.example/#thread=%zz", "https://omfp.example/#thread=%ff",
            "https://omfp.example/#thread=a%2",
        )) {
            assertNull(server.place(opened = url(link)), link)
        }
    }

    // spec: UI-2149, UI-2145
    @Test fun aNewWindowKeepsTheSpecificMessage() {
        for (anchor in listOf("a-1798460833551-0", "u-x-1", "u-0-0", "a-9007199254740991-4294967295")) {
            val address = "${server.origin}#thread=01K&message=$anchor"
            val place = server.place(opened = url(address)) ?: fail("missing message target")
            assertNotEquals(thread("01K"), place)
            val kept = server.at(place, first).kept()
            assertEquals(address, server.page(WindowPlace.fromKept(kept)))
            assertNull(WindowPlace.fromKept(kept.replace(anchor, "u-bad-2")))
            assertNull(Place.fromMessage(buildJsonObject { put("thread", "01K"); put("message", anchor) }))
            val other = server("other.example")
            assertEquals(other.origin, other.page(WindowPlace.fromKept(kept)))
        }
    }

    // spec: UI-2149
    @Test fun aBrokenMessageLinkNeverOpensTheWholeThread() {
        for (fragment in listOf(
            "workspace=01K&message=a-0-0", "thread=&message=u-7-0", "thread=01K&message=",
            "thread=01K&message=a-0-0&token=x", "thread=01K&message=a-0-0&message=u-x-2",
            "thread=01K&message=t-1-0", "thread=01K&message=a-01-0", "thread=01K&message=u-1-00",
            "thread=01K&message=u-9007199254740992-0", "thread=01K&message=a-7-4294967296",
        )) {
            assertNull(server.place(opened = url("${server.origin}#$fragment")), fragment)
        }
    }

    @Test fun twoWindowsAtOneChatAreTwo() {
        assertNotEquals(server.at(thread("01K"), first), server.at(thread("01K"), second))
        assertEquals(server.at(thread("01K"), first), server.at(thread("01K"), first))
    }

    @Test fun aKeptPlaceSurvivesTheSystem() {
        val kept = server.at(workspace("a b"), first)
        assertEquals(kept, WindowPlace.fromKept(kept.kept()))
        for (wrong in listOf(
            "", "{}", "[]", """{"window":"x","origin":"https://omfp.example/","thread":"a"}""",
            """{"window":"${first.text}","origin":"https://omfp.example/"}""",
            """{"window":"${first.text}","origin":"https://omfp.example/","thread":"a","more":1}""",
        )) {
            assertNull(WindowPlace.fromKept(wrong), wrong)
        }
    }

    @Test fun aWindowIsNamedByAUuid() {
        assertNull(WindowId.of("window"))
        assertNull(WindowId.of(first.text.uppercase().replace('0', 'A')))
        assertEquals(first.text, WindowId.of(java.util.UUID.fromString(first.text).toString())?.text)
    }
}
