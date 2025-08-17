import puppeteer from "puppeteer";
import fs from "fs-extra";
import path from "path";
import * as cheerio from "cheerio";
import axios from "axios";
import crypto from "crypto";
import { fileURLToPath } from "url";

export default async function cloneWebsitePage(targetUrl) {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);

  const outputDir = path.join(__dirname, "cloned_page");

  await fs.emptyDir(outputDir);

  const browser = await puppeteer.launch({ headless: true });
  const page = await browser.newPage();

  // Set user agent and headers
  await page.setUserAgent(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36"
  );
  await page.setExtraHTTPHeaders({
    Accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.5",
  });

  // Intercept requests to collect assets and ignore trackers
  const allRequests = new Set();
  const trackerPatterns = [
    "google-analytics.com",
    "googletagmanager.com",
    "doubleclick.net",
    "facebook.net",
    "facebook.com",
    "test-drive",
    "measurement",
    "collect",
  ];

  await page.setRequestInterception(true);
  page.on("request", (request) => {
    const url = request.url();
    // ignore data/blob URLs
    if (!url.startsWith("data:") && !url.startsWith("blob:")) {
      // add to assets if not a known tracker
      if (!trackerPatterns.some((p) => url.includes(p))) {
        allRequests.add(url);
      }
    }
    request.continue();
  });

  // Handle failed requests safely
  page.on("requestfailed", (req) => {
    const failure = req.failure();
    const url = req.url();
    // ignore trackers, log others
    if (!trackerPatterns.some((p) => url.includes(p))) {
      if (failure) {
        console.warn("Request failed:", url, failure.errorText);
      } else {
        console.warn("Request failed (unknown reason):", url);
      }
    }
  });

  // Navigate with longer timeout and networkidle2
  await page.goto(targetUrl, {
    waitUntil: ["domcontentloaded", "networkidle2"],
    timeout: 120000,
  });

  // Extra wait for lazy-loaded content
  await new Promise((resolve) => setTimeout(resolve, 5000));

  // Extract final HTML
  const html = await page.content();
  const $ = cheerio.load(html);

  const resourceMap = {};
  const assets = new Set(allRequests);

  function createUniqueFilename(assetUrl) {
    try {
      const parsed = new URL(assetUrl);
      const hash = crypto
        .createHash("md5")
        .update(assetUrl)
        .digest("hex")
        .substring(0, 8);
      let filename = path.basename(parsed.pathname) || "index.html";
      if (filename === "/" || filename === "") filename = "index.html";
      const ext = path.extname(filename) || ".html";
      const name = path.basename(filename, ext);
      const queryHash = parsed.search
        ? "_" +
          crypto
            .createHash("md5")
            .update(parsed.search)
            .digest("hex")
            .substring(0, 4)
        : "";
      const safeDir =
        path
          .dirname(parsed.pathname)
          .replace(/^\//, "")
          .replace(/\.\./g, "")
          .replace(/[^a-zA-Z0-9-_/]/g, "_") || "root";
      return path
        .join(safeDir, `${name}_${hash}${queryHash}${ext}`)
        .replace(/\\/g, "/");
    } catch {
      return `unknown_assets/${crypto
        .createHash("md5")
        .update(assetUrl)
        .digest("hex")}.bin`;
    }
  }

  function resolveUrl(url, baseUrl) {
    try {
      if (url.startsWith("//")) url = new URL(baseUrl).protocol + url;
      return new URL(url, baseUrl).href;
    } catch {
      return null;
    }
  }

  // Collect assets from HTML, inline styles, and style tags
  function collectAssets() {
    // collect from src, href, poster (but NOT content attr)
    $("[src], [href], [poster]").each((_, el) => {
      ["src", "href", "poster"].forEach((attr) => {
        const val = $(el).attr(attr);
        const resolved = val && resolveUrl(val, targetUrl);
        if (resolved && !resolved.startsWith("data:")) assets.add(resolved);
      });
    });

    // handle srcset
    $("[srcset]").each((_, el) => {
      const srcset = $(el).attr("srcset");
      if (!srcset) return;
      srcset.split(",").forEach((part) => {
        const [url] = part.trim().split(/\s+/);
        const resolved = url && resolveUrl(url, targetUrl);
        if (resolved) assets.add(resolved);
      });
    });

    // inline styles
    $("[style]").each((_, el) => {
      const style = $(el).attr("style");
      if (!style) return;
      const matches = style.match(/url\(["']?([^"')]+)["']?\)/g);
      if (matches)
        matches.forEach((m) => {
          const resolved = resolveUrl(
            m.replace(/url\(["']?|["']?\)/g, ""),
            targetUrl
          );
          if (resolved) assets.add(resolved);
        });
    });

    // <style> blocks
    $("style").each((_, el) => {
      const css = $(el).html();
      if (!css) return;
      const urls = css.match(/url\(["']?([^"')]+)["']?\)/g);
      if (urls)
        urls.forEach((m) => {
          const resolved = resolveUrl(
            m.replace(/url\(["']?|["']?\)/g, ""),
            targetUrl
          );
          if (resolved) assets.add(resolved);
        });
    });

    // 🟢 Fix Next.js <img src="/_next/image?..."> → replace with actual URL
    $("img").each((_, el) => {
      const src = $(el).attr("src");
      if (src && src.includes("/_next/image")) {
        const params = new URLSearchParams(src.split("?")[1]);
        const realSrc = params.get("url");
        if (realSrc) {
          const resolved = resolveUrl(realSrc, targetUrl);
          if (resolved) {
            assets.add(resolved);
            $(el).attr("src", resolved); // rewrite immediately
          }
        }
      }
    });
  }

  collectAssets();

  console.log(`📦 Found ${assets.size} assets`);

  // Download assets with concurrency
  const MAX_CONCURRENT = 5;
  const queue = [...assets];
  const active = new Set();
  let downloadedCount = 0;

  async function downloadAsset(url, retries = 3) {
    try {
      // Skip Next.js JS chunks
      if (url.includes("/_next/static/chunks/") && url.endsWith(".js")) {
        console.log(`⏭️ Skipped Next.js runtime JS: ${url}`);
        return;
      }

      const filename = createUniqueFilename(url);
      const filepath = path.join(outputDir, filename);
      await fs.ensureDir(path.dirname(filepath));
      const res = await axios.get(url, {
        responseType: "arraybuffer",
        timeout: 30000,
      });

      // If response is HTML but file extension is .js → skip
      const contentType = res.headers["content-type"] || "";
      if (filename.endsWith(".js") && contentType.includes("text/html")) {
        console.warn(`⚠️ Skipping invalid JS (actually HTML): ${url}`);
        return;
      }

      await fs.writeFile(filepath, res.data);
      resourceMap[url] = filename;
      downloadedCount++;
      console.log(`✅ [${downloadedCount}/${assets.size}] ${url}`);
    } catch (err) {
      if (retries > 0) {
        await downloadAsset(url, retries - 1);
      } else {
        console.warn(`⚠️ Failed: ${url} - ${err.message}`);
      }
    }
  }

  async function processQueue() {
    while (queue.length || active.size) {
      while (active.size < MAX_CONCURRENT && queue.length) {
        const url = queue.shift();
        const p = downloadAsset(url).finally(() => active.delete(p));
        active.add(p);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  await processQueue();

  // Rewrite references in HTML
  $("[src], [href], [poster], [content]").each((_, el) => {
    ["src", "href", "poster", "content"].forEach((attr) => {
      const old = $(el).attr(attr);
      const resolved = old && resolveUrl(old, targetUrl);
      if (resolved && resourceMap[resolved])
        $(el).attr(attr, resourceMap[resolved]);
    });
  });

  $("[srcset]").each((_, el) => {
    const srcset = $(el).attr("srcset");
    if (!srcset) return;
    $(el).attr(
      "srcset",
      srcset
        .split(",")
        .map((p) => {
          const [url, ...desc] = p.trim().split(/\s+/);
          const resolved = resolveUrl(url, targetUrl);
          return resolved && resourceMap[resolved]
            ? `${resourceMap[resolved]} ${desc.join(" ")}`
            : p;
        })
        .join(", ")
    );
  });

  await fs.writeFile(path.join(outputDir, "index.html"), $.html());

  console.log(`\n🎉 Page cloned! Assets: ${downloadedCount}/${assets.size}`);
  await browser.close();
  return outputDir;
}
