"""Quick news check (about 10 seconds), after every news update and in the daily diagnostics: a second opinion on what
visitors see in the ticker, Top Story and videos, in all six languages.

- repeats: two items about the same story (a different method from the Worker's own: shared words in the titles);
- off-topic words: things that are almost never politics (sport, celebrities, concerts, weddings ...). These words are
  too ambiguous for the Worker's filter itself, but an item that has one AND got past the filter is worth hiding.

Flagged items go into data/newscheck.json; the site hides them (by link or video id). Nobody has to look at anything.
Run by hand:  python scripts/newscheck.py
"""
from __future__ import annotations

import json
import os
import re
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor

from common import ROOT, iso_z, now_utc

WORKER = "https://faultlines-ai.omarezz0709.workers.dev"
ORIGIN = "https://faultlines-1pw.pages.dev"
LANGS = ("en", "de", "fr", "es", "it", "ar")
OUT = os.path.join(ROOT, "data", "newscheck.json")

# almost never politics; whole words, any of the six languages
OFF_TOPIC = re.compile(
    r"(?<!\w)(football\w*|soccer|tennis|golf(?:er)?|nba|nfl|formula ?1|f1|grand prix|olympics?|world cup|champions league|"
    r"transfer window|box office|celebrit\w+|red carpet|film festival|music festival|concert\w*|album|pop star|singer|rapper|"
    r"actor|actress|wedding|obituary|horoscope|recipe\w*|lottery|jackpot|netflix|iphone|smartphone|video ?game\w*|"
    r"fashion week|royal baby|beach boys?|"
    r"fußball\w*|bundesliga|tennis|konzert\w*|sänger\w*|schauspieler\w*|hochzeit\w*|promi\w*|lotto|rezept\w*|"
    r"ligue 1|coupe du monde|concert|chanteu\w+|acteur|actrice|mariage|recette\w*|"
    r"fútbol|liga|mundial de fútbol|concierto|cantante|actriz|boda|receta\w*|"
    r"calcio|serie a|mondiali di calcio|concerto|attore|attrice|matrimonio|ricett\w+|"
    r"كرة القدم|مباراة|الدوري|كأس العالم|حفل|مطرب|فيلم|مسلسل)(?!\w)", re.I)
# ... unless the headline is clearly politics or war after all ("military strikes on a wedding venue"; "La Liga Árabe" is
# the Arab League)
NOT_OFF_TOPIC = re.compile(
    r"liga árabe|arab league|lega araba|ligue arabe|(?<!\w)(military|army|troops|strikes?|airstrikes?|bomb\w*|killed|war|"
    r"government|minister|president\w*|election\w*|parliament|protest\w*|sanction\w*|ceasefire|coup|junta|"
    r"militär\w*|armee|angriff\w*|krieg\w*|regierung\w*|minister\w*|präsident\w*|wahl\w*|protest\w*|"
    r"militaire|armée|frappes?|guerre|gouvernement|ministre|président\w*|élection\w*|manifestation\w*|"
    r"militar\w*|ejército|ataque\w*|guerra|gobierno|ministr\w*|president\w*|eleccion\w*|"
    r"esercito|attacc\w*|governo|elezion\w*|"
    r"جيش|غارة|غارات|قصف|حرب|حكومة|وزير|رئيس|انتخاب)(?!\w)", re.I)
STOP = set(("the a an and or of to in on for with at by from as is are was were be been after over into says said amid new more "
            "than its his her their this that will would could about against between under what how why who latest live update "
            "news video watch breaking report les des une pour dans sur avec par est son ses qui que plus après avant contre entre "
            "der die das und mit von für auf ist den dem des ein eine nach über bei wie zum zur sich nicht auch als oder wird "
            "los las por para con una sobre del tras desde gli della delle degli nella sono dopo contro anche come più").split())


def fetch(path: str):
    req = urllib.request.Request(WORKER + path, headers={"Origin": ORIGIN, "User-Agent": "Mozilla/5.0 (compatible; Faultlines news check)"})
    try:
        with urllib.request.urlopen(req, timeout=25) as r:
            return json.loads(r.read())
    except Exception:
        return None


def words(t: str) -> set[str]:
    return {w.rstrip("s") for w in re.findall(r"\w{4,}", t.lower()) if w not in STOP and not w.isdigit()}


def repeats(items: list[dict]) -> list[tuple[dict, dict]]:
    """Later items that tell the same story as an earlier one in the same short list: a shared name (a capitalised word
    after the first), plus a shared word; or most of their words in common."""
    out = []
    for i, b in enumerate(items):
        wb = words(b["t"])
        nb = {w.lower() for w in re.findall(r"(?<!^)\b[A-ZÀ-Ý][\w'’-]{4,}", b["t"])}
        for a in items[:i]:
            wa = words(a["t"])
            na = {w.lower() for w in re.findall(r"(?<!^)\b[A-ZÀ-Ý][\w'’-]{4,}", a["t"])}
            shared = wa & wb
            if (na & nb and len(shared) >= 2) or (wa and wb and len(shared) / min(len(wa), len(wb)) >= 0.5 and len(shared) >= 3):
                out.append((b, a))
                break
    return out


def run() -> dict:
    jobs = [(where, lang, path) for lang in LANGS for where, path in
            (("ticker", f"/live?lang={lang}"), ("top", f"/top?lang={lang}&q=&en="), ("videos", f"/videos?lang={lang}&q=&en="))]
    with ThreadPoolExecutor(9) as ex:
        results = list(ex.map(lambda j: fetch(j[2]), jobs))
    flagged, checked, failed = [], 0, 0
    for (where, lang, _), data in zip(jobs, results):
        if data is None:
            failed += 1
            continue
        items = data.get({"ticker": "items", "top": "stories", "videos": "videos"}[where]) or []
        checked += len(items)
        key = (lambda it: it.get("id")) if where == "videos" else (lambda it: it.get("u"))
        for it in items:
            m = OFF_TOPIC.search(it.get("t", ""))
            if m and not NOT_OFF_TOPIC.search(it["t"]) and key(it):
                flagged.append({"where": where, "lang": lang, "k": key(it), "t": it["t"][:200], "why": f"off-topic word: {m.group(0)}"})
        if where != "ticker":   # repeats matter in the short lists; the long ticker is a running feed
            for b, a in repeats(items):
                if key(b):
                    flagged.append({"where": where, "lang": lang, "k": key(b), "t": b["t"][:200], "why": f"same story as: {a['t'][:90]}"})
    seen, unique = set(), []
    for f in flagged:
        if f["k"] not in seen:
            seen.add(f["k"]); unique.append(f)
    return {"checked": checked, "failed": failed, "items": unique}


def main() -> None:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except AttributeError:
        pass
    r = run()
    print(f"News check: {r['checked']} items in {len(LANGS)} languages, {len(r['items'])} flagged, {r['failed']} lists unreachable.")
    for f in r["items"]:
        print(f"  [{f['where']} {f['lang']}] {f['t'][:90]}  ({f['why']})")
    if r["failed"] == 18:
        sys.exit("The Worker couldn't be reached; the previous check stays in place.")
    save(r)


def save(r: dict) -> None:
    """Only written when the flagged list changes, so the data isn't committed (and the site republished) for nothing."""
    if r["failed"] == 18:
        return
    try:
        prev = json.load(open(OUT, encoding="utf-8"))
    except (OSError, ValueError):
        prev = {}
    if [f["k"] for f in prev.get("items", [])] != [f["k"] for f in r["items"]]:
        with open(OUT, "w", encoding="utf-8") as fh:
            json.dump({"generated": iso_z(now_utc()), "checked": r["checked"], "items": r["items"]}, fh, ensure_ascii=False, indent=1)
        print("data/newscheck.json updated.")


if __name__ == "__main__":
    main()
