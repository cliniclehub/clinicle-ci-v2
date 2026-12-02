"""The documents service's requests (A-3.4). Every limit is required: Node's `documents` config holds the defaults."""

from typing import Annotated, Any, Literal, cast

from pydantic import BaseModel, ConfigDict, Field, model_validator
from pydantic.alias_generators import to_camel

from .themes import Theme

Kind = Literal["document", "pdf", "workbook", "presentation"]
OFFICE_EXTENSIONS = {"document": "docx", "workbook": "xlsx", "presentation": "pptx"}  # kinds that take a template
CHECK_EXTENSIONS = ("docx", "xlsx", "pptx", "pdf")
ASSET_EXTENSIONS = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/svg+xml": ".svg",
}


class Wire(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class File(Wire):
    name: Annotated[str, Field(min_length=1, max_length=255)]
    mime: str
    base64: str


class Asset(File):
    id: Annotated[str, Field(pattern=r"^[0-9A-Za-z-]{1,64}$")]


class RenderLimits(Wire):
    timeout_ms: Annotated[int, Field(ge=5_000, le=540_000)]
    convert_timeout_ms: Annotated[int, Field(ge=5_000, le=540_000)]
    max_file_bytes: Annotated[int, Field(ge=1_048_576, le=1_073_741_824)]
    queue_ms: Annotated[int, Field(ge=0, le=120_000)]
    max_problems: Annotated[int, Field(ge=5, le=200)]
    param_chars: Annotated[int, Field(ge=40, le=2_000)]
    # the fact check (facts.py): whole numbers up to this are not checked; nor years this near one the person gave
    fact_small_count: Annotated[int, Field(ge=0, le=1_000)] = 10
    fact_year_window: Annotated[int, Field(ge=0, le=200)] = 10


class CoverageLimits(Wire):
    words_needed: Annotated[float, Field(ge=0, le=1)]
    words_with_numbers: Annotated[float, Field(ge=0, le=1)]
    min_word: Annotated[int, Field(ge=1, le=10)]


class DesignLimits(RenderLimits):
    slide_timeout_ms: Annotated[int, Field(ge=1_000, le=120_000)]
    deck_layout_timeout_ms: Annotated[int, Field(ge=5_000, le=540_000)]
    max_slides: Annotated[int, Field(ge=1, le=60)]
    max_slide_chars: Annotated[int, Field(ge=1_000, le=60_000)]
    max_deck_chars: Annotated[int, Field(ge=10_000, le=1_000_000)]
    review_images: Annotated[int, Field(ge=0, le=8)]
    review_image_max_bytes: Annotated[int, Field(ge=262_144, le=67_108_864)]
    box_overlap_px: Annotated[int, Field(ge=0, le=100)]
    coverage: CoverageLimits


class CoverageLists(Wire):
    number_words: dict[str, str] | None = None
    filler: list[str] | None = None
    prefixes: list[str] | None = None
    # the fact check's month names (word -> 1-12) and afternoon words ("pm"), in place of facts.py's
    month_words: dict[str, str] | None = None
    pm_words: list[str] | None = None


class Overrides(Wire):
    themes: dict[str, Theme] = {}
    default_theme: str | None = None
    fonts: list[str] | None = None
    messages: dict[str, str] = {}
    words: dict[str, dict[str, str]] = {}
    coverage: CoverageLists = CoverageLists()

    @model_validator(mode="before")
    @classmethod
    def _theme_names(cls, data: Any) -> Any:
        """A theme is named by its key."""
        fields: dict[str, Any] = cast(dict[str, Any], data) if isinstance(data, dict) else {}
        themes: Any = fields.get("themes")
        if isinstance(themes, dict):
            by_name = cast(dict[str, Any], themes)
            named: dict[str, Any] = {
                n: {**cast(dict[str, Any], t), "name": n} if isinstance(t, dict) else t for n, t in by_name.items()
            }
            return {**fields, "themes": named}
        return cast(Any, data)


class PlanSlide(Wire):
    title: str
    points: list[str]


# what the person wrote in the conversation, for the fact check (facts.py); none: the check is off
UserText = Annotated[str, Field(max_length=200_000)] | None


class RenderRequest(Wire):
    kind: Kind
    spec: dict[str, Any]
    template: File | None = None
    assets: list[Asset] = []
    limits: RenderLimits
    overrides: Overrides = Overrides()
    user_text: UserText = None


class DesignRequest(Wire):
    deck: dict[str, Any]
    plan: list[PlanSlide] | None = None
    assets: list[Asset] = []
    limits: DesignLimits
    overrides: Overrides = Overrides()
    user_text: UserText = None


class CheckRequest(Wire):
    file: File
    limits: RenderLimits
    overrides: Overrides = Overrides()


class SandboxLimits(Wire):
    timeout_ms: Annotated[int, Field(ge=5_000, le=540_000)]
    cpu_seconds: Annotated[int, Field(ge=1, le=3_600)]
    memory_mb: Annotated[int, Field(ge=128, le=8_192)]
    max_outputs: Annotated[int, Field(ge=1, le=20)]
    max_file_bytes: Annotated[int, Field(ge=1_048_576, le=1_073_741_824)]
    output_types: list[Literal["docx", "xlsx", "pptx", "pdf"]]
    output_chars: Annotated[int, Field(ge=500, le=50_000)]
    queue_ms: Annotated[int, Field(ge=0, le=120_000)]
    max_problems: Annotated[int, Field(ge=5, le=200)]
    param_chars: Annotated[int, Field(ge=40, le=2_000)]


class RunOverrides(Wire):
    messages: dict[str, str] = {}


class RunRequest(Wire):
    code: str
    files: list[File] = []
    limits: SandboxLimits
    overrides: RunOverrides = RunOverrides()
