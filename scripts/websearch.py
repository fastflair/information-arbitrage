"""Web search for the research step: DDGS text + news results as JSON on stdout.

Usage: python3 scripts/websearch.py "<query>" [max_results] [timelimit d|w|m|a (any time)]
Prints [{"title", "url", "snippet", "date", "source"}]; [] on any error (never raises).
"""
import json, sys

def main() -> None:
    q = sys.argv[1] if len(sys.argv) > 1 else ''
    n = int(sys.argv[2]) if len(sys.argv) > 2 else 8
    tl = sys.argv[3] if len(sys.argv) > 3 else 'w'
    tl = None if tl == 'a' else tl
    out = []
    try:
        from ddgs import DDGS
        d = DDGS(timeout=15)
        try:
            for r in d.news(q, max_results=n, timelimit=tl) or []:
                out.append({'title': r.get('title'), 'url': r.get('url'), 'snippet': r.get('body'), 'date': r.get('date'), 'source': r.get('source')})
        except Exception:
            pass
        if len(out) < n:
            try:
                for r in d.text(q, max_results=n - len(out), timelimit=tl) or []:
                    out.append({'title': r.get('title'), 'url': r.get('href'), 'snippet': r.get('body'), 'date': None, 'source': None})
            except Exception:
                pass
    except Exception:
        pass
    print(json.dumps(out[:n]))

main()
