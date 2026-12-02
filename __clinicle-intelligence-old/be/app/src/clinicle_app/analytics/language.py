"""analytics/language.ts: the two languages the engine answers in, and every sentence a person reads, character for
character (the Arabic as the TypeScript literals have it)."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Final

from ..core.jscase import to_lower
from ..core.jsregex import js_regex

# language.ts ARABIC_LETTER's ranges: Arabic, its supplement and both presentation-form blocks.
_ARABIC_RANGES: Final = "\U00000600-\U000006ff\U00000750-\U0000077f\U0000fb50-\U0000fdff\U0000fe70-\U0000feff"
ARABIC_LETTER: Final = js_regex(f"[{_ARABIC_RANGES}]", "u")
_ARABIC_WORD: Final = js_regex(f"[{_ARABIC_RANGES}]+", "gu")
_LATIN_WORD: Final = js_regex("[A-Za-z]+", "gu")
_FIRST_LETTER: Final = js_regex("[\\p{L}]", "u")

READ_ONLY_REFUSAL: Final = "This agent only reads approved metrics. It cannot change, add or delete data."
READ_ONLY_REFUSAL_AR: Final = "هذا الوكيل يقرأ المقاييس المعتمدة فقط، ولا يمكنه تغيير البيانات أو إضافتها أو حذفها."


def has_arabic(text: str) -> bool:
    return ARABIC_LETTER.search(text) is not None


def language_of(text: str) -> str:
    """'ar' when the question starts in Arabic or has at least as many Arabic words as Latin ones, else 'en'."""
    first = _FIRST_LETTER.search(text)
    if first and has_arabic(first.group(0)):
        return "ar"
    arabic = sum(1 for _ in _ARABIC_WORD.finditer(text))
    latin = sum(1 for _ in _LATIN_WORD.finditer(text))
    return "ar" if arabic > 0 and arabic >= latin else "en"


def label_in(language: str, name: str, synonyms: Sequence[str] | None) -> str:
    """A catalog label for an Arabic answer: the first Arabic synonym a person approved, else the name as it is."""
    if language == "en":
        return name
    for word in synonyms or ():
        if has_arabic(word):
            return word
    return name


def _quote_list(words: Sequence[str], language: str) -> str:
    return ("، " if language == "ar" else ", ").join(f'"{word}"' for word in words)


class Messages:
    """language.ts `messages(language)`."""

    def __init__(self, language: str) -> None:
        self.language = language
        ar = self.ar = language == "ar"
        self.read_only = READ_ONLY_REFUSAL_AR if ar else READ_ONLY_REFUSAL
        self.no_catalog = (
            "لا يوجد كتالوج معتمد فيه مقاييس مسموح به لهذا الوكيل ولك."
            if ar
            else "No approved catalog with metrics is granted to this bot for this person."
        )
        self.no_answer = (
            "لا يوجد مقياس معتمد يجيب عن هذا السؤال." if ar else "No approved metric answers this question."
        )
        self.which_metric = "أيّ هذه تقصد؟" if ar else "Which of these do you mean?"
        self.many_periods = (
            "يذكر السؤال أكثر من فترة. اسأل عن فترة واحدة في كل مرة."
            if ar
            else "The question names more than one period. Ask about one period at a time."
        )
        self.no_data = "لا توجد بيانات" if ar else "no data"
        self.no_rate_short = "لا نسبة" if ar else "no rate"
        self.none = "(فارغ)" if ar else "(none)"
        self.cut = " (اقتُطعت عند حد الصفوف)" if ar else " (cut at the row limit)"
        self.separator = "، " if ar else ", "
        self.did_you_mean = "هل تقصد أحد هذه؟" if ar else "Did you mean one of these?"
        self.changed_meanwhile = (
            "تغيّر التعريف الذي بُني عليه هذا الجواب أثناء تحضيره، فلم يُشغَّل أي استعلام. اطرح السؤال مرة أخرى."
            if ar
            else "The definition this answer was planned from changed while the answer was being prepared, so no "
            "query was run. Ask again."
        )

    def not_defined(self, terms: Sequence[str]) -> str:
        if self.ar:
            return (
                f"{_quote_list(terms, self.language)} غير معرّفة بعد في بيانات المؤسسة. "
                "أُرسل سؤال إلى فريق البيانات، وستتوفر الإجابة بعد اعتماد التعريف."
            )
        return (
            f"{_quote_list(terms, self.language)} {'is' if len(terms) == 1 else 'are'} not defined for this "
            "organization's data yet. The data team has been asked; this can be answered once the definition is "
            "approved."
        )

    def awaiting_approval(self, term: str) -> str:
        if self.ar:
            return f'تم شرح "{term}" وينتظر التعريف اعتماد مالك البيانات.'
        return f'"{term}" has been explained and the definition is waiting for a data owner\'s approval.'

    def understood_no_source(self, concept: str, meaning: str, missing: str) -> str:
        said = f": {meaning}" if meaning else ""
        why = f": {missing}" if missing else "."
        if self.ar:
            return f"المقياس المطلوب مفهوم ({concept}{said})، لكن المصدر المتاح لا يثبته{why}"
        return (
            f"The requested metric is understood ({concept}{said}), but the available source does not establish it{why}"
        )

    def understood_no_rule(self, concept: str) -> str:
        if self.ar:
            return f'"{concept}" معرّف، لكن لم تُعتمد بعد طريقة حسابه من البيانات المتاحة.'
        return f'"{concept}" is defined, but no calculation of it from the available data has been approved yet.'

    def also_about(self, concept: str) -> str:
        if self.ar:
            return f'السؤال يذكر أيضاً "{concept}"، وهو غير محسوب من البيانات المتاحة، لذلك لم أُجب بمقياس آخر بدلاً منه.'
        return (
            f'The question is also about "{concept}", which the available data does not establish, so no other '
            "metric was given in its place."
        )

    def model_failed(self, reason: str) -> str:
        return f"تعذّر تحليل السؤال: {reason}" if self.ar else f"The question could not be planned: {reason}"

    def not_runnable(self, reason: str) -> str:
        return f"تعذّر تشغيل الاستعلام: {reason}" if self.ar else f"The query could not be run: {reason}"

    def no_metric(self, names: str) -> str:
        if self.ar:
            return f"لا يوجد مقياس معتمد يطابق هذا السؤال. المقاييس المعتمدة: {names or 'لا شيء'}."
        return f"No approved metric matches this question. Approved metrics: {names or 'none'}."

    def conflict(self, metric: str, column: str, negated: bool, values: Sequence[str], asked: str) -> str:
        if self.ar:
            fixed = f"{metric} يعني أصلاً أن {column} {'ليس' if negated else 'هو'} {' أو '.join(values)}"
            return f"{fixed}، لكن السؤال يذكر أيضاً {asked}."
        fixed = f"{metric} already means {column} {'is not' if negated else 'is'} {' or '.join(values)}"
        return f"{fixed}, but the question also says {asked}."

    def unclear_period(self, words: Sequence[str]) -> str:
        if self.ar:
            return (
                f"لم أفهم أي فترة تقصد بـ {_quote_list(words, self.language)}. "
                "اسأل عن فترة مثل اليوم، أو هذا الشهر، أو الأسبوع الماضي، أو 2026، أو منذ 2026-01-01."
            )
        return (
            f"I could not tell which period {_quote_list(words, self.language)} means. "
            "Ask for a period such as today, this month, last week, 2026 or since 2026-01-01."
        )

    def need_start(self, until: str) -> str:
        if self.ar:
            return f"من أي تاريخ؟ اذكر بداية الفترة أيضاً، مثل: بين 2026-01-01 و {until}."
        return f"From when? Give the start of the period too, for example between 2026-01-01 and {until}."

    def no_time_column(self, metric: str) -> str:
        if self.ar:
            return f"{metric} ليس له عمود زمني معتمد، لذلك لا يمكن حصره في فترة أو عرضه عبر الزمن."
        return f"{metric} has no approved time column, so it cannot be limited to a period or shown over time."

    def no_rate(self, metric: str, denominator: str) -> str:
        if self.ar:
            return f"{metric}: لا توجد {denominator} في هذه الفترة، لذلك لا توجد نسبة"
        return f"{metric}: no {to_lower(denominator)} in this period, so there is no rate"

    def rate(
        self, metric: str, share: str, numerator: str, numerator_name: str, denominator: str, denominator_name: str
    ) -> str:
        if self.ar:
            return f"{metric}: {share} ({numerator_name}: {numerator} من أصل {denominator_name}: {denominator})"
        return (
            f"{metric}: {share} ({numerator} {to_lower(numerator_name)} of {denominator} {to_lower(denominator_name)})"
        )

    def by(self, metric: str, group: str) -> str:
        return f"{metric} حسب {group}" if self.ar else f"{metric} by {group}"

    def ranked(self, order: str) -> str:
        if self.ar:
            return "، الأعلى أولاً" if order == "desc" else "، الأقل أولاً"
        return ", highest first" if order == "desc" else ", lowest first"

    def more(self, count: str) -> str:
        """`count` as JavaScript prints the number."""
        return f"، و{count} غيرها" if self.ar else f", and {count} more"

    def where(self, labels: Sequence[str]) -> str:
        return f"حيث {' و'.join(labels)}" if self.ar else f"where {' and '.join(labels)}"

    def is_(self, column: str, values: Sequence[str]) -> str:
        if self.ar:
            return f"{column}: {' أو '.join(values)}"
        return f"{column} is one of {', '.join(values)}" if len(values) > 1 else f"{column} is {values[0]}"

    def on(self, day: str, timezone: str) -> str:
        return f"في {day} ({timezone})" if self.ar else f"on {day} ({timezone})"

    def range(self, start: str, end: str, timezone: str) -> str:
        return f"من {start} إلى {end} ({timezone})" if self.ar else f"from {start} to {end} ({timezone})"

    def period(self, series: str) -> str:
        if self.ar:
            return {"day": "اليوم", "week": "الأسبوع", "month": "الشهر"}[series]
        return series

    def read_as(self, said: str, value: str, column: str) -> str:
        if self.ar:
            return f' قُرئت "{said}" على أنها {value} ({column}).'
        return f' Read "{said}" as {value} ({column}).'

    def closest_values(self, words: Sequence[str]) -> str:
        if self.ar:
            return f"البيانات المعتمدة لا تعرّف {_quote_list(words, self.language)}. هل تقصد أحد هذه؟"
        return f"The approved data does not define {_quote_list(words, self.language)}. Did you mean one of these?"

    def unseen_before(self, count: str, days: str, counted: bool, windowed: bool) -> str:
        """`count` and `days` as JavaScript prints the numbers; `one` is whether `count === 1`."""
        if self.ar:
            within = f" خلال {days} يوماً قبل الفترة" if windowed else ""
            return f"{count} من الأحداث لم تُعرف حالتها السابقة{within}، {'وقد احتُسبت' if counted else 'ولم تُحتسب'}."
        one = count == "1"
        reach = f"in the {days} days read before the period" if windowed else "on record"
        return (
            f"{count} {'event has' if one else 'events have'} no earlier state {reach}, so "
            f"{'it is' if one else 'they are'} {'counted' if counted else 'not counted'}."
        )

    def ignored(self, words: Sequence[str]) -> str:
        if self.ar:
            these = "هذه الكلمة" if len(words) == 1 else "هذه الكلمات"
            return f" لا يعرّف الكتالوج {_quote_list(words, self.language)}، لذلك لم تستخدم الإجابة {these}."
        return (
            f" The catalog does not define {_quote_list(words, self.language)}, so the answer does not use "
            f"{'it' if len(words) == 1 else 'them'}."
        )


def messages(language: str) -> Messages:
    return Messages(language)
