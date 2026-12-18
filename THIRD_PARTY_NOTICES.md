# Third-Party Notices

## TradingView Lightweight Charts™

Copyright (с) 2025 TradingView, Inc. https://www.tradingview.com/

Lightweight Charts is distributed under the Apache License, Version 2.0:
https://www.apache.org/licenses/LICENSE-2.0

Source: https://github.com/tradingview/lightweight-charts

The application retains the library's visible TradingView attribution link on each chart.

## IP country data

The login IP list looks up countries in a database file that the server downloads from the first of these that works. The
files are not part of this repository. The application shows the credit links under the login IP list.

- IP address data powered by IPLocate.io, Creative Commons Attribution-ShareAlike 4.0: https://www.iplocate.io
- IP Geolocation by DB-IP, Creative Commons Attribution 4.0: https://db-ip.com
- ip-location-db `user-country`, Public Domain Dedication and License 1.0: https://github.com/sapics/ip-location-db

## Online country lookups

Public IPs that the file does not know are sent, one at a time and at most once a day, to these services in order until
one answers: country.is (https://country.is/) and ipwho.is (https://ipwho.is/). Answers are saved in the ip_countries table.
