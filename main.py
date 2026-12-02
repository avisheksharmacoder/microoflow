import re
import urllib.request
from pydantic import BaseModel

from microoflow import App


class UrlSource(BaseModel):
    """Provides a clean HTTPS URL for downstream nodes."""

    input_url: str = "https://example.com"
    output_url: str

    def execute(self):
        url = self.input_url.strip()
        if not url.startswith(("http://", "https://")):
            url = "https://" + url
        self.output_url = url


class WebScraper(BaseModel):
    """Fetches raw HTML text from a URL with retry support."""

    input_url: str
    input_retries: int = 2
    output_html: str
    output_status: int

    def execute(self):
        url = self.input_url.strip()
        retries = max(1, self.input_retries)
        last_err = None

        for attempt in range(1, retries + 1):
            try:
                print(f"[WebScraper] Attempt {attempt}: GET {url}")
                req = urllib.request.Request(url, headers={"User-Agent": "Microoflow/1.0"})
                with urllib.request.urlopen(req, timeout=8) as resp:
                    self.output_status = resp.status
                    self.output_html = resp.read().decode("utf-8", errors="replace")
                    return
            except Exception as err:
                last_err = err
        raise RuntimeError(f"Failed after {retries} attempts: {last_err}")


class TitleExtractor(BaseModel):
    """Extracts the page title and character length from HTML."""

    input_html: str
    output_title: str
    output_chars: int

    def execute(self):
        match = re.search(r"<title[^>]*>(.*?)</title>", self.input_html, re.I | re.S)
        title = match.group(1).strip() if match else "(no title found)"
        print(f"[TitleExtractor] Found: {title}")
        self.output_title = title
        self.output_chars = len(self.input_html)


app = App(title="Microoflow Studio").register(UrlSource, WebScraper, TitleExtractor)

if __name__ == "__main__":
    app.start()
