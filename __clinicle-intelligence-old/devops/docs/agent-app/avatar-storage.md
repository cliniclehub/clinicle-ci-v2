# Avatar attachment lifecycle

## Default avatar

A bot with no uploaded or generated picture shows the Clinicle Intelligence
orbit avatar: the mark's three dots on a soft glass tile, drawn in the app as
SVG rather than stored as a file, so it never touches the attachment store.
Its dots take the bot's colour (the brand's sky, deep sky and mint teal for
the default bot) and move gently with what the bot is doing; they hold still
when the computer asks for reduced motion. A bot can still wear one of the
other bodies, and an uploaded or generated picture replaces the drawn avatar
entirely, as described below.

## Stored pictures

Bot avatars intentionally reuse the image attachment store. Uploads and
generated images therefore get the same size checks, owner-only filesystem
permissions, immutable serving URL, and raster-only MIME allowlist as message
images.

## Image provider

Open a bot's profile, find **Avatar → Generate with AI**, optionally describe
the image, then choose **Generate avatar**. The provider is the base (and
backup) set in **Settings → Image generation**, the same one bots use for
images in a chat; see [Image generation](image-generation.md).

## Deferred cleanup

Replacing or removing an avatar does **not** delete the prior file yet. The
current attachment record has no provenance: the same generated filename can
be referenced by a bot profile, by one or more persisted messages, or by both.
Deleting a file merely because no current bot uses it could break a historical
message, so broad "unreferenced file" cleanup is not reference-safe.

A future bounded cleanup may delete only files recorded as avatar-owned at
creation time. Before deleting one candidate it must still verify that:

1. no bot has that `avatarUrl`;
2. no active or archived task/room message references its stored path; and
3. the filename belongs to the avatar-owned registry, not the legacy shared
   attachment pool.

Cleanup should process a small fixed number of candidates per run and retain a
grace period. Until that provenance registry exists, retaining an old avatar is
the safe non-destructive behavior.
