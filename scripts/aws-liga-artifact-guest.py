"""Stage a small authenticated ZIP in one job-scoped GitHub artifact blob."""

import base64
import hmac
import io
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile


PACKET_SIZE = 65_536
PACKET_NAME = "packet.json"
BLOCK_ID = base64.b64encode(b"liga-report").decode()


def zip_packet(config, slot, content):
    payload = json.dumps(
        {"slot": slot, "revision": config["revision"], **content}, separators=(",", ":")
    ).encode()
    signature = hmac.digest(bytes.fromhex(config["key"]), payload, "sha256").hex()
    packet = json.dumps({"payload": base64.b64encode(payload).decode(), "signature": signature}).encode()
    if len(packet) > PACKET_SIZE:
        raise ValueError("Guest artifact exceeds its size limit")
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as handle:
        handle.writestr(PACKET_NAME, packet.ljust(PACKET_SIZE, b" "))
    return archive.getvalue()


def verify_packet(config, slot, archive):
    with zipfile.ZipFile(archive) as handle:
        entries = handle.infolist()
        if (
            len(entries) != 1
            or entries[0].filename != PACKET_NAME
            or entries[0].file_size != PACKET_SIZE
            or entries[0].compress_type != zipfile.ZIP_STORED
        ):
            raise ValueError("Malformed guest artifact")
        packet = json.loads(handle.read(entries[0]))
    payload = base64.b64decode(packet["payload"], validate=True)
    expected = hmac.digest(bytes.fromhex(config["key"]), payload, "sha256").hex()
    if not hmac.compare_digest(packet["signature"], expected):
        raise ValueError("Guest artifact authentication failed")
    content = json.loads(payload)
    if content["slot"] != slot or content["revision"] != config["revision"]:
        raise ValueError("Unexpected guest artifact slot or commit")
    return content


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def stage_packet(config, slot, content):
    url = config["uploads"][slot] + "&comp=block&blockid=" + urllib.parse.quote(BLOCK_ID, safe="")
    request = urllib.request.Request(
        url, data=zip_packet(config, slot, content), method="PUT", headers={"x-ms-version": "2021-12-02"}
    )
    opener = urllib.request.build_opener(NoRedirect)
    for attempt in range(3):
        try:
            with opener.open(request, timeout=12) as response:
                if response.status != 201:
                    raise ValueError("Unexpected guest upload status")
                return
        except urllib.error.HTTPError as error:
            print(f"Guest artifact upload HTTP {error.code}", file=sys.stderr)
            if error.code not in (408, 429, 500, 502, 503, 504):
                break
        except (urllib.error.URLError, TimeoutError):
            print("Guest artifact upload connection failed", file=sys.stderr)
        if attempt < 2:
            time.sleep(attempt + 1)
    raise ValueError("Unable to stage guest artifact")


def main():
    command, slot, *arguments = sys.argv[1:]
    config = json.load(sys.stdin)
    if command == "verify":
        print(json.dumps(verify_packet(config, slot, arguments[0])))
    elif command == "stage":
        with open(arguments[0], encoding="utf8") as handle:
            stage_packet(config, slot, json.load(handle))
    else:
        raise ValueError("Unknown guest artifact command")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, zipfile.BadZipFile):
        print("Guest artifact operation failed", file=sys.stderr)
        sys.exit(1)
