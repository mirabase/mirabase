# shellcheck shell=sh
# Ports that `fetch` refuses to connect to, shared by scripts/self-host.sh, scripts/setup-models.sh and
# scripts/install.sh. POSIX sh: install.sh runs under `sh`.
#
# The Fetch standard has a list of "bad ports" (ports of mail, IRC, SIP and other services a web page must not be able
# to talk to). Browsers and Node.js (`fetch`, and so the TypeScript SDK and the console in a browser) refuse a URL on
# one of them before any connection is made: Node.js reports `TypeError: fetch failed` with the cause `bad port`. curl,
# Python and Go do not have the list, so the API looks healthy from the shell while the SDK cannot reach it.
# The list: https://fetch.spec.whatwg.org/#port-blocking

# fetch_blocked_port <port>: 0 when `fetch` refuses the port.
fetch_blocked_port() {
  case "$1" in
    1|7|9|11|13|15|17|19|20|21|22|23|25|37|42|43|53|69|77|79|87|95|101|102|103|104|109|110|111|113|115|117|119|123|135|137|139|143|161|179|389|427|465|512|513|514|515|526|530|531|532|540|548|554|556|563|587|601|636|989|990|993|995|1719|1720|1723|2049|3659|4045|4190|5060|5061|6000|6566|6665|6666|6667|6668|6669|6679|6697|10080) return 0 ;;
    *) return 1 ;;
  esac
}

# fetch_blocked_port_advice <port> <variable>: one line saying what breaks and what to do.
fetch_blocked_port_advice() {
  printf '%s\n' "port $1 ($2) is on the list of ports that fetch refuses: browsers and Node.js, and so the TypeScript SDK and the console, fail with \"bad port\" before they connect, while curl, Python and Go work. Choose another port, for example $2=4020 in .env (https://fetch.spec.whatwg.org/#port-blocking)"
}
