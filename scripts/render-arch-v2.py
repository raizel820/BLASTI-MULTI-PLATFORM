import asyncio
import os
from playwright.async_api import async_playwright

HTML = '/home/z/my-project/scripts/backup-arch-v2.html'
OUT = '/home/z/my-project/download/backup-architecture-v2-target.png'

async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        page = await browser.new_page(viewport={'width': 1400, 'height': 900}, device_scale_factor=2)
        await page.goto(f'file://{HTML}', wait_until='networkidle')
        await page.wait_for_timeout(500)
        el = page.locator('#root')
        bbox = await el.bounding_box()
        if bbox:
            await page.set_viewport_size({'width': max(1400, int(bbox['width'] + 100)), 'height': int(bbox['height'] + 100)})
            await page.wait_for_timeout(200)
        await el.screenshot(path=OUT)
        await browser.close()
        print(f'OK {OUT} ({os.path.getsize(OUT)/1024:.0f}KB)')

asyncio.run(main())
