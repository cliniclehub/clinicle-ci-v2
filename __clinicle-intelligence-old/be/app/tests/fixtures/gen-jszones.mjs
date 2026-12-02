// Node writes the time-zone rules the Python ports tell time by, so both runtimes use ICU's: Node 24.22 carries tz
// 2026e, while Python reads the system's tzdata (2026f on the Mac this was written on, which differs for
// America/Havana and others) and no tzdata package is installed.
//   node be/app/tests/fixtures/gen-jszones.mjs            print src/clinicle_app/core/jszones.py
//   node be/app/tests/fixtures/gen-jszones.mjs --write    rewrite it
// tests/crosslang/test_tz_parity.py checks the file is what this Node writes, and core/jstime.py reads it.
//
// The domain is 1970-01-01 to 2101-01-01 (UTC): every instant a local-time schedule computes is within nine days of
// now, and a cron preview of three runs reaches past 2100 only for a pattern rarer than once in 25 years. Beyond it,
// core/jstime.py raises DomainError, which the shadow counts as skipped. ICU computes years after 2037 from each zone's
// final rule, so a longer domain would only grow the file with repeats.
import { writeFileSync } from "node:fs";

// The ICU versions known to give these very rules: each writes this same file, the proof tests/crosslang/
// test_tz_parity.py takes under whichever it runs. Add one only if its output differs in nothing.
const ICU_VERSIONS = ["78.3", "79.1"];
if (!ICU_VERSIONS.includes(process.versions.icu)) throw new Error(`ICU ${process.versions.icu} is none of ${ICU_VERSIONS.join(", ")}: see be/app/README.md, "how to add a Node"`);

const START = Date.UTC(1970, 0, 1);
const END = Date.UTC(2101, 0, 1);
// Offsets are read every 12 hours, and each change is bisected to the millisecond. The closest two changes in the
// domain are about 7 days apart (Brazil in 2000, Gaza in the 2040s); a pair closer than STEP that returned to the same
// offset would go unseen, so the generator refuses any pair closer than four steps.
const STEP = 12 * 3600_000;

// The names Python's zoneinfo.available_timezones() listed (system tzdata 2026f, and Debian's, which adds "localtime"),
// probed so that Intl's links and aliases are found: Intl.supportedValuesOf gives only its canonical names.
const IANA = `
Africa/Abidjan Africa/Accra Africa/Addis_Ababa Africa/Algiers Africa/Asmara Africa/Asmera Africa/Bamako
Africa/Bangui Africa/Banjul Africa/Bissau Africa/Blantyre Africa/Brazzaville Africa/Bujumbura Africa/Cairo
Africa/Casablanca Africa/Ceuta Africa/Conakry Africa/Dakar Africa/Dar_es_Salaam Africa/Djibouti Africa/Douala
Africa/El_Aaiun Africa/Freetown Africa/Gaborone Africa/Harare Africa/Johannesburg Africa/Juba Africa/Kampala
Africa/Khartoum Africa/Kigali Africa/Kinshasa Africa/Lagos Africa/Libreville Africa/Lome Africa/Luanda
Africa/Lubumbashi Africa/Lusaka Africa/Malabo Africa/Maputo Africa/Maseru Africa/Mbabane Africa/Mogadishu
Africa/Monrovia Africa/Nairobi Africa/Ndjamena Africa/Niamey Africa/Nouakchott Africa/Ouagadougou Africa/Porto-Novo
Africa/Sao_Tome Africa/Timbuktu Africa/Tripoli Africa/Tunis Africa/Windhoek America/Adak America/Anchorage
America/Anguilla America/Antigua America/Araguaina America/Argentina/Buenos_Aires America/Argentina/Catamarca
America/Argentina/ComodRivadavia America/Argentina/Cordoba America/Argentina/Jujuy America/Argentina/La_Rioja
America/Argentina/Mendoza America/Argentina/Rio_Gallegos America/Argentina/Salta America/Argentina/San_Juan
America/Argentina/San_Luis America/Argentina/Tucuman America/Argentina/Ushuaia America/Aruba America/Asuncion
America/Atikokan America/Atka America/Bahia America/Bahia_Banderas America/Barbados America/Belem America/Belize
America/Blanc-Sablon America/Boa_Vista America/Bogota America/Boise America/Buenos_Aires America/Cambridge_Bay
America/Campo_Grande America/Cancun America/Caracas America/Catamarca America/Cayenne America/Cayman America/Chicago
America/Chihuahua America/Ciudad_Juarez America/Coral_Harbour America/Cordoba America/Costa_Rica America/Coyhaique
America/Creston America/Cuiaba America/Curacao America/Danmarkshavn America/Dawson America/Dawson_Creek
America/Denver America/Detroit America/Dominica America/Edmonton America/Eirunepe America/El_Salvador
America/Ensenada America/Fort_Nelson America/Fort_Wayne America/Fortaleza America/Glace_Bay America/Godthab
America/Goose_Bay America/Grand_Turk America/Grenada America/Guadeloupe America/Guatemala America/Guayaquil
America/Guyana America/Halifax America/Havana America/Hermosillo America/Indiana/Indianapolis America/Indiana/Knox
America/Indiana/Marengo America/Indiana/Petersburg America/Indiana/Tell_City America/Indiana/Vevay
America/Indiana/Vincennes America/Indiana/Winamac America/Indianapolis America/Inuvik America/Iqaluit
America/Jamaica America/Jujuy America/Juneau America/Kentucky/Louisville America/Kentucky/Monticello America/Knox_IN
America/Kralendijk America/La_Paz America/Lima America/Los_Angeles America/Louisville America/Lower_Princes
America/Maceio America/Managua America/Manaus America/Marigot America/Martinique America/Matamoros America/Mazatlan
America/Mendoza America/Menominee America/Merida America/Metlakatla America/Mexico_City America/Miquelon
America/Moncton America/Monterrey America/Montevideo America/Montreal America/Montserrat America/Nassau
America/New_York America/Nipigon America/Nome America/Noronha America/North_Dakota/Beulah
America/North_Dakota/Center America/North_Dakota/New_Salem America/Nuuk America/Ojinaga America/Panama
America/Pangnirtung America/Paramaribo America/Phoenix America/Port-au-Prince America/Port_of_Spain
America/Porto_Acre America/Porto_Velho America/Puerto_Rico America/Punta_Arenas America/Rainy_River
America/Rankin_Inlet America/Recife America/Regina America/Resolute America/Rio_Branco America/Rosario
America/Santa_Isabel America/Santarem America/Santiago America/Santo_Domingo America/Sao_Paulo America/Scoresbysund
America/Shiprock America/Sitka America/St_Barthelemy America/St_Johns America/St_Kitts America/St_Lucia
America/St_Thomas America/St_Vincent America/Swift_Current America/Tegucigalpa America/Thule America/Thunder_Bay
America/Tijuana America/Toronto America/Tortola America/Vancouver America/Virgin America/Whitehorse America/Winnipeg
America/Yakutat America/Yellowknife Antarctica/Casey Antarctica/Davis Antarctica/DumontDUrville Antarctica/Macquarie
Antarctica/Mawson Antarctica/McMurdo Antarctica/Palmer Antarctica/Rothera Antarctica/South_Pole Antarctica/Syowa
Antarctica/Troll Antarctica/Vostok Arctic/Longyearbyen Asia/Aden Asia/Almaty Asia/Amman Asia/Anadyr Asia/Aqtau
Asia/Aqtobe Asia/Ashgabat Asia/Ashkhabad Asia/Atyrau Asia/Baghdad Asia/Bahrain Asia/Baku Asia/Bangkok Asia/Barnaul
Asia/Beirut Asia/Bishkek Asia/Brunei Asia/Calcutta Asia/Chita Asia/Choibalsan Asia/Chongqing Asia/Chungking
Asia/Colombo Asia/Dacca Asia/Damascus Asia/Dhaka Asia/Dili Asia/Dubai Asia/Dushanbe Asia/Famagusta Asia/Gaza
Asia/Harbin Asia/Hebron Asia/Ho_Chi_Minh Asia/Hong_Kong Asia/Hovd Asia/Irkutsk Asia/Istanbul Asia/Jakarta
Asia/Jayapura Asia/Jerusalem Asia/Kabul Asia/Kamchatka Asia/Karachi Asia/Kashgar Asia/Kathmandu Asia/Katmandu
Asia/Khandyga Asia/Kolkata Asia/Krasnoyarsk Asia/Kuala_Lumpur Asia/Kuching Asia/Kuwait Asia/Macao Asia/Macau
Asia/Magadan Asia/Makassar Asia/Manila Asia/Muscat Asia/Nicosia Asia/Novokuznetsk Asia/Novosibirsk Asia/Omsk
Asia/Oral Asia/Phnom_Penh Asia/Pontianak Asia/Pyongyang Asia/Qatar Asia/Qostanay Asia/Qyzylorda Asia/Rangoon
Asia/Riyadh Asia/Saigon Asia/Sakhalin Asia/Samarkand Asia/Seoul Asia/Shanghai Asia/Singapore Asia/Srednekolymsk
Asia/Taipei Asia/Tashkent Asia/Tbilisi Asia/Tehran Asia/Tel_Aviv Asia/Thimbu Asia/Thimphu Asia/Tokyo Asia/Tomsk
Asia/Ujung_Pandang Asia/Ulaanbaatar Asia/Ulan_Bator Asia/Urumqi Asia/Ust-Nera Asia/Vientiane Asia/Vladivostok
Asia/Yakutsk Asia/Yangon Asia/Yekaterinburg Asia/Yerevan Atlantic/Azores Atlantic/Bermuda Atlantic/Canary
Atlantic/Cape_Verde Atlantic/Faeroe Atlantic/Faroe Atlantic/Jan_Mayen Atlantic/Madeira Atlantic/Reykjavik
Atlantic/South_Georgia Atlantic/St_Helena Atlantic/Stanley Australia/ACT Australia/Adelaide Australia/Brisbane
Australia/Broken_Hill Australia/Canberra Australia/Currie Australia/Darwin Australia/Eucla Australia/Hobart
Australia/LHI Australia/Lindeman Australia/Lord_Howe Australia/Melbourne Australia/NSW Australia/North
Australia/Perth Australia/Queensland Australia/South Australia/Sydney Australia/Tasmania Australia/Victoria
Australia/West Australia/Yancowinna Brazil/Acre Brazil/DeNoronha Brazil/East Brazil/West CET CST6CDT Canada/Atlantic
Canada/Central Canada/Eastern Canada/Mountain Canada/Newfoundland Canada/Pacific Canada/Saskatchewan Canada/Yukon
Chile/Continental Chile/EasterIsland Cuba EET EST EST5EDT Egypt Eire Etc/GMT Etc/GMT+0 Etc/GMT+1 Etc/GMT+10
Etc/GMT+11 Etc/GMT+12 Etc/GMT+2 Etc/GMT+3 Etc/GMT+4 Etc/GMT+5 Etc/GMT+6 Etc/GMT+7 Etc/GMT+8 Etc/GMT+9 Etc/GMT-0
Etc/GMT-1 Etc/GMT-10 Etc/GMT-11 Etc/GMT-12 Etc/GMT-13 Etc/GMT-14 Etc/GMT-2 Etc/GMT-3 Etc/GMT-4 Etc/GMT-5 Etc/GMT-6
Etc/GMT-7 Etc/GMT-8 Etc/GMT-9 Etc/GMT0 Etc/Greenwich Etc/UCT Etc/UTC Etc/Universal Etc/Zulu Europe/Amsterdam
Europe/Andorra Europe/Astrakhan Europe/Athens Europe/Belfast Europe/Belgrade Europe/Berlin Europe/Bratislava
Europe/Brussels Europe/Bucharest Europe/Budapest Europe/Busingen Europe/Chisinau Europe/Copenhagen Europe/Dublin
Europe/Gibraltar Europe/Guernsey Europe/Helsinki Europe/Isle_of_Man Europe/Istanbul Europe/Jersey Europe/Kaliningrad
Europe/Kiev Europe/Kirov Europe/Kyiv Europe/Lisbon Europe/Ljubljana Europe/London Europe/Luxembourg Europe/Madrid
Europe/Malta Europe/Mariehamn Europe/Minsk Europe/Monaco Europe/Moscow Europe/Nicosia Europe/Oslo Europe/Paris
Europe/Podgorica Europe/Prague Europe/Riga Europe/Rome Europe/Samara Europe/San_Marino Europe/Sarajevo
Europe/Saratov Europe/Simferopol Europe/Skopje Europe/Sofia Europe/Stockholm Europe/Tallinn Europe/Tirane
Europe/Tiraspol Europe/Ulyanovsk Europe/Uzhgorod Europe/Vaduz Europe/Vatican Europe/Vienna Europe/Vilnius
Europe/Volgograd Europe/Warsaw Europe/Zagreb Europe/Zaporozhye Europe/Zurich Factory GB GB-Eire GMT GMT+0 GMT-0 GMT0
Greenwich HST Hongkong Iceland Indian/Antananarivo Indian/Chagos Indian/Christmas Indian/Cocos Indian/Comoro
Indian/Kerguelen Indian/Mahe Indian/Maldives Indian/Mauritius Indian/Mayotte Indian/Reunion Iran Israel Jamaica
Japan Kwajalein Libya MET MST MST7MDT Mexico/BajaNorte Mexico/BajaSur Mexico/General NZ NZ-CHAT Navajo PRC PST8PDT
Pacific/Apia Pacific/Auckland Pacific/Bougainville Pacific/Chatham Pacific/Chuuk Pacific/Easter Pacific/Efate
Pacific/Enderbury Pacific/Fakaofo Pacific/Fiji Pacific/Funafuti Pacific/Galapagos Pacific/Gambier
Pacific/Guadalcanal Pacific/Guam Pacific/Honolulu Pacific/Johnston Pacific/Kanton Pacific/Kiritimati Pacific/Kosrae
Pacific/Kwajalein Pacific/Majuro Pacific/Marquesas Pacific/Midway Pacific/Nauru Pacific/Niue Pacific/Norfolk
Pacific/Noumea Pacific/Pago_Pago Pacific/Palau Pacific/Pitcairn Pacific/Pohnpei Pacific/Ponape Pacific/Port_Moresby
Pacific/Rarotonga Pacific/Saipan Pacific/Samoa Pacific/Tahiti Pacific/Tarawa Pacific/Tongatapu Pacific/Truk
Pacific/Wake Pacific/Wallis Pacific/Yap Poland Portugal ROC ROK Singapore Turkey UCT US/Alaska US/Aleutian
US/Arizona US/Central US/East-Indiana US/Eastern US/Hawaii US/Indiana-Starke US/Michigan US/Mountain US/Pacific
US/Samoa UTC Universal W-SU WET Zulu
localtime
`.trim().split(/\s+/u);
// Names ICU knows beyond the IANA tzdata: SystemV/*, US/Pacific-New and Canada/East-Saskatchewan, kept from older
// releases, the three-letter ids it takes from Java, and Etc/GMT offsets past tzdata's. Probed; only those Intl accepts
// are kept. Intl also accepts ES2024's offset ids ("+05:30", "-08:00", "+05", "-00"), which name no zone and so no rules:
// they are left out, and core/jstime.py refuses them.
const ICU_EXTRAS = [
  ..."AST4 AST4ADT CST6 CST6CDT EST5 EST5EDT HST10 MST7 MST7MDT PST8 PST8PDT YST9 YST9YDT".split(" ").map((name) => `SystemV/${name}`),
  "US/Pacific-New", "Canada/East-Saskatchewan",
  ..."ACT AET AGT ART AST BET BST CAT CNT CST CTT EAT ECT IET IST JST MIT NET NST PLT PNT PRT PST SST VST".split(" "),
  ...Array.from({ length: 25 }, (_, hours) => [`Etc/GMT+${hours}`, `Etc/GMT-${hours}`]).flat(),
  "Etc/Unknown", "Factory", "GMT+00:00", "UT", "Z",
];

const resolved = (name) => {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
};

const iana = new Set(IANA.map((name) => name.toLowerCase()));
const names = new Map();
for (const name of new Set([...Intl.supportedValuesOf("timeZone"), ...IANA, ...ICU_EXTRAS])) {
  const zone = resolved(name);
  if (zone === null) continue;
  // Intl reads a name without regard to ASCII case, so one table keyed by lower case serves every spelling.
  for (const spelling of [name.toLowerCase(), name.toUpperCase()]) {
    if (resolved(spelling) !== zone) throw new Error(`${spelling} resolves to ${resolved(spelling)}, ${name} to ${zone}`);
  }
  if (resolved(zone) !== zone) throw new Error(`${name} resolves to ${zone}, which resolves to ${resolved(zone)}`);
  const key = name.toLowerCase();
  if (names.has(key) && names.get(key) !== zone) throw new Error(`${key} resolves to both ${names.get(key)} and ${zone}`);
  names.set(key, zone);
}
for (const zone of new Set(names.values())) {
  if (names.get(zone.toLowerCase()) !== zone) throw new Error(`${zone} is resolved to but was not probed`);
}

const OFFSET = /GMT(?:([+-])(\d\d):(\d\d)(?::(\d\d))?)?$/u;
/** The zone's UTC offset at an instant, in milliseconds, as Intl formats it ("GMT-00:44:30"). */
function offsetReader(zone) {
  const format = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" });
  return (at) => {
    const text = format.format(at);
    const match = OFFSET.exec(text);
    if (!match) throw new Error(`${zone} at ${at}: no offset in ${JSON.stringify(text)}`);
    if (!match[1]) return 0;
    const seconds = (Number(match[2]) * 60 + Number(match[3])) * 60 + Number(match[4] ?? 0);
    return (match[1] === "+" ? 1 : -1) * seconds * 1000;
  };
}

/** The offset at START and each change after it, [instant, offset from then], to the millisecond. */
function history(zone) {
  const offsetAt = offsetReader(zone);
  const changes = [];
  const initial = offsetAt(START);
  let at = START;
  let current = initial;
  while (at < END - 1) {
    const next = Math.min(at + STEP, END - 1);
    if (offsetAt(next) === current) {
      at = next;
      continue;
    }
    let low = at;
    let high = next;
    while (high - low > 1) {
      const middle = low + Math.floor((high - low) / 2);
      if (offsetAt(middle) === current) low = middle;
      else high = middle;
    }
    current = offsetAt(high);
    changes.push([high, current]);
    at = high;
  }
  return { initial, changes };
}

const rules = new Map();
for (const zone of [...new Set(names.values())].sort()) {
  const { initial, changes } = history(zone);
  const offsets = [initial];
  let previous = START;
  const encoded = [];
  for (const [at, offset] of changes) {
    if (at % 1000 !== 0 || offset % 1000 !== 0) throw new Error(`${zone}: a change at ${at} to ${offset} is not on a whole second`);
    if (previous !== START && at - previous < 4 * STEP) throw new Error(`${zone}: changes at ${previous} and ${at} are closer than four steps`);
    if (!offsets.includes(offset)) offsets.push(offset);
    encoded.push(`${((at - previous) / 1000).toString(36)}${offsets.indexOf(offset).toString(36)}`);
    previous = at;
  }
  if (offsets.length > 36) throw new Error(`${zone} has more than 36 offsets`);
  rules.set(zone, `${offsets.map((offset) => offset / 1000).join(",")}|${encoded.join(",")}`);
}

// The header names the ICU and tz versions, not Node's: any Node with the same rules writes the same file.
const lines = [
  '"""Time-zone rules as Node\'s own Intl applies them, written by tests/fixtures/gen-jszones.mjs under ICU',
  `${ICU_VERSIONS.join(" or ")} (tz ${process.versions.tz}). Do not edit by hand: rerun the generator.`,
  "",
  "NAMES maps every zone name Intl.DateTimeFormat accepts, in lower case (Intl reads a name without regard to ASCII",
  "case), to the spelling resolvedOptions().timeZone gives it. ICU_ONLY holds those of them the IANA tzdata lacks.",
  "RULES gives each resolved zone's UTC offsets from DOMAIN_START_MS (1970-01-01) to DOMAIN_END_MS (2101-01-01) as",
  '"<offsets>|<changes>": the offsets in seconds, the first holding from the start, and each change as the seconds since',
  "the previous change (or the start) in base 36 followed by one base-36 digit, the index of the offset it begins.",
  '"""',
  "",
  "from __future__ import annotations",
  "",
  "from typing import Final",
  "",
  `TZ_VERSION: Final = ${JSON.stringify(process.versions.tz)}`,
  `ICU_VERSIONS: Final = (${ICU_VERSIONS.map((icu) => JSON.stringify(icu)).join(", ")})`,
  `DOMAIN_START_MS: Final = ${START}`,
  `DOMAIN_END_MS: Final = ${END}`,
  "",
  "NAMES: Final[dict[str, str]] = {",
  ...[...names].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, zone]) => `    ${JSON.stringify(key)}: ${JSON.stringify(zone)},`),
  "}",
  "",
  "ICU_ONLY: Final[frozenset[str]] = frozenset({",
  ...[...names.keys()].filter((key) => !iana.has(key)).sort().map((key) => `    ${JSON.stringify(key)},`),
  "})",
  "",
  "RULES: Final[dict[str, str]] = {",
  ...[...rules].map(([zone, rule]) => `    ${JSON.stringify(zone)}: ${JSON.stringify(rule)},`),
  "}",
  "",
];

const text = lines.join("\n");
const target = new URL("../../src/clinicle_app/core/jszones.py", import.meta.url);
if (process.argv.includes("--write")) writeFileSync(target, text);
else process.stdout.write(text);
