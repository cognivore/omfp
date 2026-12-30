package tech.okashi.omfp.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Where a window of omfp is: at a chat, or at the new chat of a workspace. omfp tells it (UI-2112) and opens on it. */
class Place private constructor(val kind: Kind, val id: String, internal val message: String? = null) {
    enum class Kind(val key: String) { Thread("thread"), Workspace("workspace") }

    /** The fragment omfp opens on: `thread=…` or `workspace=…` (UI-214). */
    val fragment: String get() = "${kind.key}=${Percent.encode(id)}" + (message?.let { "&message=$it" } ?: "")

    /** Only new windows and their saved state may add a message (UI-2145, UI-2149). */
    internal fun atMessage(anchor: String): Place? {
        if (kind != Kind.Thread || anchor.length > 29) return null
        val match = anchorShape.matchEntire(anchor) ?: return null
        val (time, occurrence) = match.destructured
        if (time != "x" && time.toLong() > 9_007_199_254_740_991L) return null
        if (occurrence.toLong() > 4_294_967_295L) return null
        return Place(kind, id, anchor)
    }

    override fun equals(other: Any?): Boolean =
        other is Place && other.kind == kind && other.id == id && other.message == message

    override fun hashCode(): Int = 31 * (31 * kind.hashCode() + id.hashCode()) + message.hashCode()

    override fun toString(): String = "${kind.key} $id"

    companion object {
        /** Longer than any id omfp makes; a window's place is kept by the system. */
        private const val MAX_ID_BYTES = 256
        private val anchorShape = Regex("[ua]-(x|0|[1-9][0-9]{0,15})-(0|[1-9][0-9]{0,9})")

        fun of(kind: Kind, id: String): Place? =
            if (id.isEmpty() || id.toByteArray(Charsets.UTF_8).size > MAX_ID_BYTES) null else Place(kind, id)

        private fun named(key: String, id: String): Place? = Kind.entries.firstOrNull { it.key == key }?.let { of(it, id) }

        /** What omfp posts to `omfpPlace`: `{ thread: "…" }` or `{ workspace: "…" }`. Anything else is no place. */
        fun fromMessage(message: JsonElement): Place? {
            val (key, value) = (message as? JsonObject)?.entries?.singleOrNull() ?: return null
            val id = (value as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
            return named(key, id)
        }

        internal fun fromFragment(fragment: String): Place? {
            val target = fragment.substringBefore('&')
            val cut = target.indexOf('=')
            if (cut < 0) return null
            val id = Percent.decode(target.substring(cut + 1)) ?: return null
            val place = named(target.substring(0, cut), id) ?: return null
            if (target == fragment) return place
            val field = fragment.substringAfter('&')
            if (!field.startsWith("message=")) return null
            return place.atMessage(field.removePrefix("message="))
        }
    }
}

/** A window's own name: opening a place always makes a window, though another shows the same chat. */
@JvmInline
value class WindowId private constructor(val text: String) {
    companion object {
        private val shape = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

        /** A UUID in lower case, as `java.util.UUID` prints it; `null` for anything else. */
        fun of(text: String): WindowId? = if (shape.matches(text)) WindowId(text) else null
    }
}

/** A place on one server. The system keeps it for each window, so a window comes back to its own chat. */
class WindowPlace internal constructor(val window: WindowId, val origin: String, val place: Place) {
    override fun equals(other: Any?): Boolean =
        other is WindowPlace && other.window == window && other.origin == origin && other.place == place

    override fun hashCode(): Int = 31 * window.hashCode() + place.hashCode()

    /** What the system keeps for the window. */
    fun kept(): String = buildJsonObject {
        put("window", window.text)
        put("origin", origin)
        put(place.kind.key, place.id)
        place.message?.let { put("message", it) }
    }.toString()

    companion object {
        /** The place [kept] stands for; `null` when it is not one, as after an update that keeps places otherwise. */
        fun fromKept(kept: String): WindowPlace? {
            val fields = Json.objectOrNull(kept) ?: return null
            if (fields.size !in 3..4) return null
            val window = Json.string(fields["window"])?.let(WindowId::of) ?: return null
            val origin = Json.string(fields["origin"]) ?: return null
            val place = Place.fromMessage(JsonObject(fields - "window" - "origin" - "message")) ?: return null
            if ("message" !in fields) return WindowPlace(window, origin, place)
            val target = place.atMessage(Json.string(fields["message"]) ?: return null) ?: return null
            return WindowPlace(window, origin, target)
        }
    }
}

/** [window] at [place] on this server. */
fun ServerAddress.at(place: Place, window: WindowId): WindowPlace = WindowPlace(window, origin, place)

/**
 * The page a window opens: its own place where it kept one, else where the app starts, which in the app of a view is
 * that view (UI-1008). A place kept from another server means nothing on this one.
 */
fun ServerAddress.page(at: WindowPlace?, app: ViewApp? = null): String =
    if (at == null || at.origin != origin) start(app) else "$origin#${at.place.fragment}"

/** The place a link to a new window names, when it is omfp itself opened on one: `/#thread=…`. */
fun ServerAddress.place(opened: Url): Place? {
    if (!holds(opened) || opened.path !in setOf("", "/") || opened.query != null) return null
    return opened.fragment?.let(Place::fromFragment)
}
