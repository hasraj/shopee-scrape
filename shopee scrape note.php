So the simplest path is:

install Node.js on your computer
install Playwright
run one .js scraper locally

---------------

For future runs, use this pattern:

Start Chrome manually:
& "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\ShopeeProfile" --profile-directory="Default"
Log in to Shopee and keep that browser open.

Run:

Set-Location f:\workflows
node .\shopee-simple-profile-scraper.js --item-name "FamiGel 30g - Lubrificante Íntimo com pH Neutro em Bisnaga" --connect-url "http://127.0.0.1:9222" --output "f:\workflows\famigel-results.json"


-----------------

Use it like this.

First, start Chrome manually the same way as before:

& "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\ShopeeProfile" --profile-directory="Default"

-------------

Then run a batch scrape to JSON + CSV:

Set-Location f:\workflows
node .\shopee-simple-profile-scraper.js --input-file "f:\workflows\sample-products.csv" --input-column "item_name" --connect-url "http://127.0.0.1:9222" --output "f:\workflows\shopee-results.json" --csv-output "f:\workflows\shopee-results.csv"

---------

read/write data to google sheet:

Set-Location f:\workflows
node .\shopee-simple-profile-scraper.js --connect-url "http://127.0.0.1:9222" --input-column "item_name" --google-service-account "f:\workflows\google-service-account.json" --google-input-sheet-url "https://docs.google.com/spreadsheets/d/1_7ET-bk1E26Yln0T7YDYfoRsPcAeFY0fJ2PO9LtK1eU/edit?gid=1339410764#gid=1339410764" --google-output-sheet-url "https://docs.google.com/spreadsheets/d/1_7ET-bk1E26Yln0T7YDYfoRsPcAeFY0fJ2PO9LtK1eU/edit?gid=763066060#gid=763066060" --google-append-header --output "f:\workflows\shopee-results.json" --csv-output "f:\workflows\shopee-results.csv"


