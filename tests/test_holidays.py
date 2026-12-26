import json
import unittest
from collections import Counter
from datetime import date
from pathlib import Path
from urllib.parse import urlsplit


DATA = Path(__file__).resolve().parents[1] / "public" / "holidays.json"


def unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate holiday data key")
    return result


class HolidayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.years = json.loads(DATA.read_text(encoding="utf-8"), object_pairs_hook=unique_object)["years"]

    def test_calendar_entries(self):
        for year, calendar in self.years.items():
            source = urlsplit(calendar["source"])
            self.assertEqual(source.scheme, "https")
            self.assertTrue(source.hostname.endswith(".gov.cn"))
            for key, entry in calendar["days"].items():
                with self.subTest(day=key):
                    day = date.fromisoformat(key)
                    self.assertEqual(key, day.isoformat())
                    self.assertEqual(str(day.year), year)
                    self.assertTrue(entry["name"].strip())
                    self.assertIn(entry["type"], {"off", "work"})
                    if entry["type"] == "work":
                        self.assertGreaterEqual(day.weekday(), 5)

    def test_annual_totals_include_linked_weekends(self):
        # Count by Gregorian date, even for a New Year holiday starting in December.
        totals = {
            "2018": (29, 7), "2019": (28, 6), "2020": (30, 6), "2021": (31, 7),
            "2022": (32, 7), "2023": (28, 7), "2024": (30, 8), "2025": (28, 5),
            "2026": (33, 6), "2027": (29, 5),
        }
        for year, (off, work) in totals.items():
            with self.subTest(year=year):
                counts = Counter(item["type"] for item in self.years[year]["days"].values())
                self.assertEqual(counts, {"off": off, "work": work})

    def test_amendments_and_boundary_days(self):
        cases = {
            # https://app.www.gov.cn/govdata/gov/201903/22/436883/article.html
            "2019-05-04": ("劳动节", "off"),
            "2019-05-05": ("劳动节", "work"),
            # https://app.www.gov.cn/govdata/gov/202001/27/453442/article.html
            "2020-02-01": ("春节", "off"),
            "2020-02-02": ("春节", "off"),
            "2022-12-31": ("元旦", "off"),
            "2023-01-02": ("元旦", "off"),
            "2025-10-08": ("国庆中秋", "off"),
            "2026-01-04": ("元旦", "work"),
            "2026-02-23": ("春节", "off"),
            "2026-09-20": ("国庆节", "work"),
            "2027-01-31": ("春节", "work"),
            "2027-02-13": ("春节", "off"),
            "2027-02-14": ("春节", "work"),
            "2027-09-15": ("中秋节", "off"),
        }
        for day, (name, kind) in cases.items():
            self.assertEqual(self.years[day[:4]]["days"][day], {"name": name, "type": kind}, day)
        self.assertNotIn("2024-02-09", self.years["2024"]["days"])
