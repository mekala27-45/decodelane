"""End-to-end checks on the static site, using Chromium."""
import csv
import os
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import sync_playwright, expect


class Static(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".mjs": "text/javascript"}

    def log_message(self, *args):
        pass


def check(browser, url, width):
    page = browser.new_page(viewport={"width": width, "height": 960})
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("response", lambda r: errors.append(str(r.status)) if r.status >= 400 else None)
    page.on("request", lambda r: errors.append("External request") if not r.url.startswith(url) else None)
    page.goto(url)
    loc = page.locator
    expect(loc("#ready")).to_be_visible()
    expect(loc("#job")).to_have_value("C00101")
    expect(loc("#story")).to_contain_text("14,110")
    expect(loc("#score")).to_contain_text("Whole prompt 68")
    expect(loc("#guide")).to_contain_text("1,024 tokens")
    expect(loc("#bound")).to_contain_text("9.5 ms")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    if os.getenv("CAPTURE"):
        page.screenshot(path=f"../lane-{width}.png")
    loc("#apply").click()
    expect(loc("#chunkValue")).to_have_text("1,024")
    expect(loc("#ready")).to_be_visible()
    expect(loc("#apply")).to_be_disabled()
    expect(loc("#bound")).to_contain_text("69.5 ms")
    expect(loc("#bound")).to_contain_text("512 tokens")
    loc("#costs summary").click()
    loc("#prefillRate").fill("16")
    expect(loc("#guide")).to_contain_text("512 tokens")
    expect(loc("#apply")).to_be_enabled()
    loc("#prefillRate").fill("32")
    expect(loc("#apply")).to_be_disabled()
    expect(loc("#guide")).to_contain_text("1,024 tokens")
    loc("#costs summary").click()
    loc("#limit").press("Home")
    expect(loc("#guide")).to_contain_text("No tested size")
    page.get_by_role("radio", name="Chat", exact=True).check()
    expect(loc("#job")).to_have_value("T00083")
    loc("#query").fill("t00005")
    expect(loc("#body button")).to_have_count(1)
    loc("#body button").click()
    expect(loc("#job")).to_have_value("T00005")
    loc("#restore").click()
    expect(loc("#job")).to_have_value("C00101")
    with page.expect_download() as event:
        loc("#export").click()
    with event.value.path().open(encoding="utf-8", newline="") as f:
        records = list(csv.DictReader(f))
    assert len(records) == 128 and records[100]["id"] == "C00101"
    assert float(records[100]["whole_max_gap_ms"]) == 460.9375
    assert float(records[100]["chunked_max_gap_ms"]) == 6.5
    page.get_by_role("radio", name="My CSV", exact=True).check()
    expect(loc("#export")).to_be_disabled()
    for sample, valid in [(b"1,2,3", False), (b"one,0,16,1", True), (b"oops,0,120000,8", False)]:
        loc("#file").set_input_files({"name": "local.csv", "mimeType": "text/csv",
                                    "buffer": b"id,arrival,prompt,output\n"+sample})
        if valid:
            expect(loc("#story")).to_contain_text("one-token reply")
            expect(loc("#export")).to_be_enabled()
        else:
            expect(loc("#state.error")).to_be_visible()
            expect(loc("#ready")).to_be_hidden()
            expect(loc("#export")).to_be_disabled()
    loc("#restore").click()
    expect(loc("#job")).to_have_value("C00101")
    loc("#fit").click()
    expect(loc("#calibration")).to_be_visible()
    loc("#sample").click()
    expect(loc("#fitMessage")).to_contain_text("Synthetic example")
    expect(loc("#fitResults")).to_be_visible()
    expect(loc("#fitMessage")).to_contain_text("100 steps for fitting")
    assert loc("#calibration").evaluate("(e) => e.scrollWidth <= e.clientWidth")
    if os.getenv("CAPTURE"):
        page.screenshot(path=f"../lane-fit-{width}.png")
    loc("#steps").set_input_files({"name": "bad.csv", "mimeType": "text/csv",
                                 "buffer": b"prefill,decode,duration_ms\n12,0,15"})
    expect(loc("#fitMessage.error")).to_be_visible()
    expect(loc("#accept")).to_be_hidden()
    loc("#steps").set_input_files(Path(__file__).resolve().parents[1]/"docs"/"data"/"steps.csv")
    expect(loc("#fitMessage")).to_contain_text("Local measurements")
    loc("#accept").click()
    expect(loc("#fitStatus")).to_contain_text("Local measurements applied")
    expect(loc("#ready")).to_have_attribute("aria-busy","false")
    assert 19 < float(loc("#prefillRate").input_value()) < 21
    expect(loc("#guide")).to_contain_text("512 tokens")
    loc("#restore").click()
    expect(loc("#fitStatus")).to_be_empty()
    expect(loc("#guide")).to_contain_text("1,024 tokens")
    loc("#about").click()
    expect(loc("#method")).to_be_visible()
    page.keyboard.press("Escape")
    expect(loc("#method")).to_be_hidden()
    assert not errors, errors
    page.close()
    print(f"{width}px passed default, sweep, budget, search, CSV export, local import and reset")


def check_pressure(browser, url, width):
    page = browser.new_page(viewport={"width": width, "height": 960})
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("response", lambda r: errors.append(str(r.status)) if r.status >= 400 else None)
    page.on("request", lambda r: errors.append("External request") if not r.url.startswith(url) else None)
    page.goto(url + "pressure.html")
    loc = page.locator
    expect(loc("#labContent")).to_be_visible()
    expect(loc("#statusMsg")).to_contain_text("Hand case (pressure)")
    expect(loc("#policyChart")).to_be_visible()
    expect(loc("#policyChart .chart-row")).to_have_count(6)
    expect(loc("#compareBody tr")).to_have_count(3)
    expect(loc("#ledgerBody tr")).to_have_count(2)
    expect(loc("#csvUploadWrap")).to_be_hidden()
    expect(loc("#windowControls")).to_be_hidden()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    if os.getenv("CAPTURE"):
        page.screenshot(path=f"../pressure-{width}.png", full_page=True)

    # Click a step button, verify aria-pressed and focus retention, then arrow-navigate
    step2_btn = loc("button.step-btn", has_text="S2")
    step2_btn.click()
    expect(loc("button.step-btn", has_text="S2")).to_have_attribute("aria-pressed", "true")
    expect(loc("button.step-btn", has_text="S2")).to_be_focused()
    page.keyboard.press("ArrowRight")
    expect(loc("#inspectorTitle")).to_contain_text("Step 3")
    expect(loc("button.step-btn", has_text="S3")).to_have_attribute("aria-pressed", "true")
    expect(loc("button.step-btn", has_text="S3")).to_be_focused()
    page.keyboard.press("Home")
    expect(loc("#inspectorTitle")).to_contain_text("Step 1")

    # Burst preset visualization and tradeoff check
    loc("label.pill", has_text="Burst").click()
    expect(page.get_by_role("radio", name="Burst", exact=True)).to_be_checked()
    expect(loc("#operatorTakeaway")).to_contain_text("26.40625")
    expect(loc("#operatorTakeaway")).to_contain_text("22.125")
    expect(loc("#operatorTakeaway")).to_contain_text("10.5")
    expect(loc("#policyChart")).to_contain_text("26.40625 ms")
    expect(loc("#policyChart")).to_contain_text("22.125 ms")
    expect(loc("#policyChart")).to_contain_text("10.5 ms")
    track_widths = page.evaluate(
        """() => Array.from(document.querySelectorAll('#policyChart .chart-group')).map(
            g => Array.from(g.querySelectorAll('.chart-track')).map(t => t.getBoundingClientRect().width)
        )"""
    )
    assert len(track_widths) == 2 and all(len(w) == 3 and max(w) - min(w) <= 0.5 for w in track_widths), track_widths
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    if os.getenv("CAPTURE"):
        page.screenshot(path=f"../pressure-burst-{width}.png", full_page=True)

    # Switch to Control preset by clicking visible label (no force)
    loc("label.pill", has_text="Control (13)").click()
    expect(page.get_by_role("radio", name="Control (13)", exact=True)).to_be_checked()
    expect(loc("#capacityInput")).to_have_value("13")
    expect(loc("#operatorTakeaway")).to_contain_text("0 evictions")

    # Switch policies
    loc("label.tab-pill", has_text="Swap").click()
    expect(page.get_by_role("radio", name="Swap", exact=True)).to_be_checked()
    loc("label.tab-pill", has_text="FIFO").click()
    expect(page.get_by_role("radio", name="FIFO", exact=True)).to_be_checked()

    # Switch to invalid capacity edge case
    loc("#capacityInput").fill("4")
    loc("#capacityInput").press("Tab")
    expect(loc("#statusMsg.error")).to_be_visible()
    expect(loc("#exportCsvBtn")).to_be_disabled()

    # Custom CSV with >24 steps (30 steps) and paging regression check
    loc("label.pill", has_text="My CSV").click()
    expect(loc("#csvUploadWrap")).to_be_visible()
    expect(loc("#exportCsvBtn")).to_be_disabled()

    # Malformed upload shows error and clears stale trace
    loc("#csvFile").set_input_files({
        "name": "bad.csv",
        "mimeType": "text/csv",
        "buffer": b"id,arrival_step,prompt,output\n1,2,3\n",
    })
    expect(loc("#statusMsg.error")).to_be_visible()
    expect(loc("#labContent")).to_be_hidden()
    expect(loc("#exportCsvBtn")).to_be_disabled()

    # Upload valid >24-step trace
    loc("#capacityInput").fill("40")
    loc("#capacityInput").press("Tab")
    loc("#csvFile").set_input_files({
        "name": "long.csv",
        "mimeType": "text/csv",
        "buffer": b"id,arrival_step,prompt,output\nR1,1,2,29\n",
    })
    expect(loc("#labContent")).to_be_visible()
    expect(loc("#windowControls")).to_be_visible()
    expect(loc("#windowLabel")).to_contain_text("Showing steps 1–24 of 30")
    loc("#winNextBtn").click()
    expect(loc("#windowLabel")).to_contain_text("Showing steps 7–30 of 30")
    expect(loc("#winNextBtn")).to_be_disabled()
    loc("#winPrevBtn").click()
    expect(loc("#windowLabel")).to_contain_text("Showing steps 1–24 of 30")
    loc("#laneScroll").focus()
    page.keyboard.press("End")
    expect(loc("#inspectorTitle")).to_contain_text("Step 30")
    expect(loc("#windowLabel")).to_contain_text("Showing steps 7–30 of 30")
    page.keyboard.press("Home")
    expect(loc("#inspectorTitle")).to_contain_text("Step 1")
    expect(loc("#windowLabel")).to_contain_text("Showing steps 1–24 of 30")

    # Malformed upload after valid custom CSV must clear stale trace
    loc("#csvFile").set_input_files({
        "name": "malformed.csv",
        "mimeType": "text/csv",
        "buffer": b"wrong,header\nA,1\n",
    })
    expect(loc("#statusMsg.error")).to_be_visible()
    expect(loc("#labContent")).to_be_hidden()
    expect(loc("#exportCsvBtn")).to_be_disabled()

    # Reset restores hand preset
    loc("#resetBtn").click()
    expect(loc("#capacityInput")).to_have_value("9")
    expect(loc("#labContent")).to_be_visible()
    expect(loc("#csvUploadWrap")).to_be_hidden()

    # Export CSV download check
    with page.expect_download() as event:
        loc("#exportCsvBtn").click()
    with event.value.path().open(encoding="utf-8", newline="") as f:
        records = list(csv.DictReader(f))
    assert len(records) == 2 and records[0]["id"] == "A"

    # Return link works
    loc(".back-link").click()
    expect(loc("#ready")).to_be_visible()
    assert not errors, errors
    page.close()
    print(f"{width}px passed pressure lab hand case, burst chart, step focus/keyboard, control preset, >24-step paging, malformed import, policy switch, reset, CSV export and return link")


if __name__ == "__main__":
    docs = Path(__file__).resolve().parents[1] / "docs"
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(Static, directory=docs)) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with sync_playwright() as pw:
                browser = pw.chromium.launch()
                for w in (1440, 390, 768):
                    check(browser, f"http://127.0.0.1:{server.server_port}/", w)
                    check_pressure(browser, f"http://127.0.0.1:{server.server_port}/", w)
                browser.close()
        finally:
            server.shutdown()
            thread.join()
