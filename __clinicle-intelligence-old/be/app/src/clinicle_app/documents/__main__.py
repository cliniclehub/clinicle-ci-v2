"""`python -m clinicle_app.documents`: serve the render or the sandbox role, probe a running one, or do one job
(worker.py)."""

import argparse
import asyncio
import http.client
import os
import socket
import sys
from pathlib import Path


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, path: str) -> None:
        super().__init__("localhost", timeout=4)
        self.path = path

    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="clinicle_app.documents")
    commands = parser.add_subparsers(dest="command", required=True)
    serving = commands.add_parser("serve", help="serve the render or the sandbox role")
    serving.add_argument("--role", choices=["render", "sandbox"], default="render")
    serving.add_argument("--socket", required=True)
    commands.add_parser("health", help="exit 0 when the service answers its health route").add_argument(
        "--socket", required=True
    )
    commands.add_parser("job", help="do the job in a folder (run by the service)").add_argument("folder", type=Path)
    args = parser.parse_args(argv)

    if args.command == "job":
        from .worker import run

        run(args.folder)
        return 0
    if args.command == "health":
        try:
            connection = UnixConnection(args.socket)
            connection.request("GET", "/v1/health")
            return 0 if connection.getresponse().status == 200 else 1
        except OSError:
            return 1
    from .service import serve

    asyncio.run(serve(args.socket, os.environ, args.role))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
