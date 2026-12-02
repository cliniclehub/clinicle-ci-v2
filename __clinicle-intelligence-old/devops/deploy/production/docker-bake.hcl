# The three production images. Run through build.sh from the repository root, which sets TAG and REVISION.
# The `base-*` targets are stages of the repository's own Dockerfiles, used as build contexts and never tagged.

variable "TAG" { default = "dev" }
variable "REVISION" { default = "unknown" }
# The engine CLIs and Grok the local stack (devops/deploy/compose.yaml) adds to the server; ENGINES="" leaves them out.
variable "ENGINES" { default = "@anthropic-ai/claude-code @openai/codex" }
variable "GROK_VERSION" { default = "1.0.41" }
# The committed non-.py files under be/app/src, one per line (build.sh): the only data the compiled app may carry.
variable "TRACKED_DATA" { default = "" }
# "1" adds the Knowledge Base's Docling reader and its models to the server (devops/deploy/Dockerfile python-app).
variable "DOCLING" { default = "" }

group "default" { targets = ["server", "documents", "speech"] }

target "_image" {
  context   = "."
  platforms = ["linux/amd64"]
  labels = {
    "org.opencontainers.image.version"  = TAG
    "org.opencontainers.image.revision" = REVISION
  }
}

target "_base" {
  context    = "."
  dockerfile = "devops/deploy/Dockerfile"
  platforms  = ["linux/amd64"]
}
target "base-runtime" {
  inherits = ["_base"]
  target   = "runtime"
}
target "base-python-app" {
  inherits = ["_base"]
  target   = "python-app"
  args     = { DOCLING = DOCLING }
}
target "base-icu" {
  inherits = ["_base"]
  target   = "icu"
}
target "base-docker-cli" {
  inherits = ["_base"]
  target   = "docker-cli"
}
target "base-build" {
  inherits = ["_base"]
  target   = "build"
}
target "base-documents-deps" {
  context    = "."
  dockerfile = "devops/deploy/documents/Dockerfile"
  target     = "deps"
  platforms  = ["linux/amd64"]
}
target "base-speech-models" {
  context    = "."
  dockerfile = "devops/deploy/speech/Dockerfile"
  target     = "models"
  platforms  = ["linux/amd64"]
}

# The server, with the engine CLIs and Grok installed as devops/deploy/Dockerfile's `server` stage does.
target "server" {
  inherits   = ["_image"]
  dockerfile = "devops/deploy/production/Dockerfile"
  target     = "server"
  contexts = {
    runtime      = "target:base-runtime"
    python-app   = "target:base-python-app"
    icu          = "target:base-icu"
    docker-cli   = "target:base-docker-cli"
    build        = "target:base-build"
  }
  args = {
    ENGINES      = ENGINES
    GROK_VERSION = GROK_VERSION
    TRACKED_DATA = TRACKED_DATA
  }
  tags = ["clinicle-intelligence:${TAG}"]
}
target "documents" {
  inherits   = ["_image"]
  dockerfile = "devops/deploy/production/documents.Dockerfile"
  contexts   = { deps = "target:base-documents-deps" }
  args       = { TRACKED_DATA = TRACKED_DATA }
  tags       = ["clinicle-documents-production:${TAG}"]
}
target "speech" {
  inherits   = ["_image"]
  dockerfile = "devops/deploy/production/speech.Dockerfile"
  contexts   = { models = "target:base-speech-models" }
  args       = { TRACKED_DATA = TRACKED_DATA }
  tags       = ["clinicle-speech-production:${TAG}"]
}
