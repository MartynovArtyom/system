"""Запрос данных у Системы из кода (Т09.97). Сети у кода нет: спрашивает исполнитель, отвечает Система."""
import json
import socket

SOCKET = "/tmp/.system-data"


class DataError(Exception):
    """Система данных не дала; текст — причина."""


def request(name, params=None):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as link:
        link.connect(SOCKET)
        link.sendall(json.dumps({"name": name, "params": params}).encode())
        link.shutdown(socket.SHUT_WR)
        reply = b""
        while chunk := link.recv(4096):
            reply += chunk
    if not reply:
        raise DataError("no answer")
    note = json.loads(reply)
    if "error" in note:
        raise DataError(note["error"])
    with open(note["path"], "rb") as file:
        answer = json.load(file)
    if "error" in answer:
        raise DataError(answer["error"])
    return answer["data"]
