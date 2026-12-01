"""Inspect rendered BSE IPO HTML with Scrapling. Outputs JSON and never writes to Firestore."""

import argparse
from datetime import datetime, timedelta, timezone
import json
import math
from pathlib import Path
import sys
import time
from urllib.parse import urljoin, urlsplit

from scrapling.parser import Selector

IST = timezone(timedelta(hours=5, minutes=30))
BSE_ORIGIN = "https://www.bseindia.com"
BSE_LIST = BSE_ORIGIN + "/publicissue"
BSE_DEMAND_PATH = "/markets/publicissues/bsedemandschedule_new"


def cells(row):
    return [" ".join(cell.get_all_text().split()) for cell in row.css("th, td")]


def issue_list(page):
    issues = []
    for row in page.css("table tbody tr"):
        fields = cells(row)
        if len(fields) != 8 or fields[6] != "IPO":
            continue
        name, platform, opens, closes, price, _, _, status = fields
        if platform.upper() not in {"MAINBOARD", "SME"}:
            continue
        href = row.css("a::attr(href)").get()
        if not href or urlsplit(href).path.lower() != "/markets/publicissues/displayipo":
            raise ValueError(f"Missing BSE issue link for {name}")
        issues.append({
            "name": name,
            "board": platform.upper(),
            "open": datetime.strptime(opens, "%d-%m-%Y").date().isoformat(),
            "close": datetime.strptime(closes, "%d-%m-%Y").date().isoformat(),
            "offerPrice": price,
            "status": status,
            "url": urljoin("https://www.bseindia.com/", urlsplit(href).path + "?" + urlsplit(href).query),
        })
    if not issues:
        raise ValueError("No IPO rows found in rendered BSE HTML")
    return issues


def bid_table(page):
    for table in page.css("table"):
        rows = [cells(row) for row in table.css("tr")]
        if ["Price (₹)", "Quantity"] not in rows:
            continue
        timestamp = next((row[0] for row in rows if len(row) == 1 and
                          row[0].startswith("Last updated on ")), None)
        if timestamp is None:
            continue
        start = rows.index(["Price (₹)", "Quantity"]) + 1
        quotes = []
        for row in rows[start:]:
            if len(row) != 2:
                continue
            price, quantity = row
            quantity = quantity.replace(",", "")
            if (price == "Cut-off" or price.replace(".", "", 1).isdigit()) and quantity.isdigit():
                quotes.append({"price": price, "quantity": int(quantity)})
        if quotes:
            return {"exchangeUpdatedText": timestamp, "priceQuantities": quotes}
    raise ValueError("No timestamped bid-quantity table found")


def demand_schedule(page):
    for table in page.css("table"):
        rows = [cells(row) for row in table.css("tr")]
        if not any("No. of times of total meant for the category" in row for row in rows):
            continue
        heading = next((row[0] for row in rows if len(row) == 1 and "Last updated on" in row[0]), "")
        issuer, _, observed = heading.partition("Last updated on")
        if not issuer.strip() or not observed.strip():
            continue
        source_at = datetime.strptime(observed.strip(), "%d %b %Y | %I:%M:%S %p").replace(tzinfo=IST)
        categories = {}
        for row in rows:
            if len(row) < 4:
                continue
            name, offered, bids, multiple = row[-4:]
            label = name.casefold()
            if label == "total":
                key = "total"
            elif label.startswith("qualified institutional buyers"):
                key = "qib"
            elif "more than ten lakh" in label:
                key = "bnii"
            elif "upto ten lakh" in label:
                key = "snii"
            elif label.startswith("non institutional investors (niis)"):
                key = "nii"
            elif label.startswith("retail individual investors"):
                key = "retail"
            elif label == "employee reserved":
                key = "employee"
            else:
                continue
            if multiple in {"", "-"}:
                continue
            shares = int(offered.replace(",", ""))
            bid_shares = int(bids.replace(",", ""))
            ratio = float(multiple.replace(",", ""))
            if (shares <= 0 or bid_shares < 0 or not math.isfinite(ratio)
                    or abs(ratio - bid_shares / shares) > 0.0051 or key in categories):
                raise ValueError(f"Invalid BSE demand row for {name}")
            categories[key] = ratio
        if "total" in categories:
            return {"name": issuer.strip(), "sourceAt": source_at.isoformat(), "exchange": "BSE",
                    "scope": "EXCHANGE_ONLY", **categories}
    raise ValueError("No validated BSE demand schedule found")


def poll_demand(url, attempts, interval):
    from curl_cffi.requests.exceptions import RequestException
    from scrapling.fetchers import Fetcher

    all_succeeded = True
    for attempt in range(1, attempts + 1):
        checked_at = datetime.now(IST).isoformat(timespec="seconds")
        try:
            page = Fetcher.get(url, timeout=10, retries=1)
            if page.status != 200:
                raise ValueError(f"BSE returned HTTP {page.status}")
            print(json.dumps({"attempt": attempt, "checkedAt": checked_at, **demand_schedule(page)}), flush=True)
        except (RequestException, ValueError) as error:
            all_succeeded = False
            print(f"Attempt {attempt}/{attempts} at {checked_at}: {error}", file=sys.stderr, flush=True)
        if attempt < attempts:
            time.sleep(interval)
    return 0 if all_succeeded else 1


def load_public_page(page, url):
    response = page.goto(url, wait_until="domcontentloaded")
    if response is None or not response.ok:
        raise ValueError(f"BSE page returned HTTP {response.status if response else 'unknown'}")


def collect_bse(output):
    from playwright.sync_api import Error, sync_playwright

    snapshots = []
    errors = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch()
        page = browser.new_page()
        page.set_default_timeout(15000)
        load_public_page(page, BSE_LIST)
        page.locator('table tbody a[href*="type=IPO" i]').first.wait_for()
        issues = issue_list(Selector(page.content()))
        for issue in issues:
            if issue["status"].casefold() != "live":
                continue
            try:
                load_public_page(page, issue["url"])
                link = page.get_by_role("link", name="BSE Demand Schedule", exact=True)
                href = link.get_attribute("href")
                if not href:
                    raise ValueError("BSE Demand Schedule link missing")
                url = urljoin(BSE_ORIGIN, href)
                parts = urlsplit(url)
                if parts.scheme != "https" or parts.netloc != "www.bseindia.com" or parts.path.lower() != BSE_DEMAND_PATH:
                    raise ValueError("Unexpected BSE Demand Schedule URL")
                load_public_page(page, url)
                page.get_by_text("No. of times of total meant for the category", exact=True).wait_for()
                snapshot = demand_schedule(Selector(page.content()))
                if snapshot["name"].casefold() != issue["name"].casefold():
                    raise ValueError("BSE Demand Schedule issuer does not match the IPO")
                snapshots.append({**snapshot, "url": page.url, "fetchedAt": datetime.now(IST).isoformat()})
            except (Error, ValueError) as error:
                errors.append({"name": issue["name"], "error": str(error)})
        browser.close()
    report = {"checkedAt": datetime.now(IST).isoformat(), "issues": issues, "snapshots": snapshots, "errors": errors}
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"BSE: {len(issues)} IPOs, {len(snapshots)} demand snapshots, {len(errors)} failures")
    return 1 if errors else 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parsers = {"issues": issue_list, "bid-quantities": bid_table, "demand": demand_schedule}
    parser.add_argument("kind", choices=[*parsers, "collect"])
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("html", type=Path, nargs="?")
    source.add_argument("--url", help="Public BSE Demand Schedule URL")
    source.add_argument("--output", type=Path, help="Write a live BSE collection report")
    parser.add_argument("--attempts", type=int, default=1)
    parser.add_argument("--interval", type=int, default=15, help="Seconds between live checks")
    args = parser.parse_args()
    if args.kind == "collect":
        if not args.output:
            parser.error("Collect mode requires --output")
        sys.exit(collect_bse(args.output))
    if args.output:
        parser.error("--output requires collect mode")
    if args.url:
        url = urlsplit(args.url)
        if (args.kind != "demand" or url.scheme != "https" or url.netloc != "www.bseindia.com"
                or url.path.lower() != "/markets/publicissues/bsedemandschedule_new"):
            parser.error("Live checks require a public BSE Demand Schedule URL and demand mode")
        if args.attempts < 1 or args.interval < 1:
            parser.error("Attempts and interval must be positive")
        sys.exit(poll_demand(args.url, args.attempts, args.interval))
    parse = parsers[args.kind]
    try:
        print(json.dumps(parse(Selector(args.html.read_text(encoding="utf-8-sig"))), indent=2))
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")
