"""Исполнитель песочницы (карточка 6.64, #369). Процесс 1 контейнера: берёт одно задание, исполняет код, отдаёт итог, завершается.

Вход:  /in/job-<id>/{code.py, files/, answers/} пишет Система, здесь только чтение.
Готовность: /out/r/ready. Вход Система пишет, только пока она есть: значит, прошлого кода уже нет и чужого он не прочтёт.
Итог:  /out/r/<id>/{claimed, requests/<n>.json, f<n>, result.json}; result.json появляется последним.

Работает от root контейнера, у которого из прав только SETUID, SETGID и KILL: чужой файл он ни прочесть, ни стереть
не может, поэтому такое делает помощник от пользователя кода.
"""
import json
import os
import re
import resource
import selectors
import shutil
import signal
import socket
import stat
import subprocess
import sys
import time

START = time.monotonic()

IN, OUT, OWN = "/in", "/out", "/out/r"
READY = f"{OWN}/ready"
CODE_USER = 10001
RESULTS = "/tmp/out"
SOCKET = "/tmp/.system-data"
JOB = re.compile(r"job-([0-9a-f-]{36})")

MB = 1024 * 1024
RUN_SECONDS = 60
LIFE_SECONDS = 120  # от «взято»: сам исполнитель завис
TAKE_SECONDS = 30  # сколько ждать, пока Система заберёт итог
IDLE_SECONDS = 3600  # простаивающий контейнер перезапускается: так он берёт обновлённый gVisor
MIN_LIFE = 10.5  # Docker удваивает паузу перезапуска, если контейнер прожил меньше 10 с
MEMORY = 640 * MB
PROCESSES = 64
TEXT_MAX = 200_000
FILES_MAX = 50
FILES_BYTES = 60 * MB
REQUESTS_MAX = 200
REQUEST_BYTES = 64 * 1024
LINKS_MAX = 32
OUT_OF_MEMORY = 87  # boot.py

ENV = {
    "PATH": "/usr/local/bin:/usr/bin:/bin",
    "HOME": "/tmp",
    "LANG": "C.UTF-8",
    "OPENBLAS_NUM_THREADS": "1",
}


class NotClean(Exception):
    """В папке итога осталось чужое: следующий запуск мог бы это прочесть."""


def leave(code=0):
    """Завершиться, прожив не меньше MIN_LIFE."""
    kill_code()
    time.sleep(max(0, MIN_LIFE - (time.monotonic() - START)))
    sys.stdout.flush()
    os._exit(code)


def kill_code():
    """Остановить всех, кроме себя: исполнитель — процесс 1, остальные принадлежат коду."""
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        try:
            os.kill(-1, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return
        time.sleep(0.01)
    os._exit(3)  # не остановились: с процессом 1 ядро снимет всех


def as_code(script):
    subprocess.run(["/bin/sh", "-c", script], user=CODE_USER, group=CODE_USER, extra_groups=[], env=ENV,
                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20)


def wipe_foreign():
    """Стереть всё, что код оставил в папке итога. Сначала обрезать: удалённый файл держит место, пока контейнер жив.

    Одним проходом, а не процессом на файл: запуск процесса под gVisor дорогой, а файлов бывает до предела папки, 4096.
    """
    as_code(f"cd {OUT} && find . -mindepth 1 -maxdepth 1 -user {CODE_USER} ! -type l -exec chmod -R u+rwX {{}} +; "
            f"find . -mindepth 1 -user {CODE_USER} -type f -exec truncate -s 0 {{}} +; "
            f"find . -mindepth 1 -maxdepth 1 -user {CODE_USER} -exec rm -rf {{}} +")


def wipe_own(path):
    for folder, _, names in os.walk(path):
        for name in names:
            os.truncate(os.path.join(folder, name), 0)
    shutil.rmtree(path)


def put(path, data):
    with open(path + ".new", "wb") as file:
        file.write(data)
    os.rename(path + ".new", path)


def current_job():
    """Папка задания. Система держит не больше одной."""
    for name in os.listdir(IN):
        if found := JOB.fullmatch(name):
            return found[1]
    return None


def put_result(job, status, **more):
    put(f"{OWN}/{job}/result.json", json.dumps({"v": 1, "status": status, **more}).encode())


def wait_taken(job):
    deadline = time.monotonic() + TAKE_SECONDS
    while time.monotonic() < deadline:
        if current_job() != job:
            wipe_own(f"{OWN}/{job}")
            return
        time.sleep(0.05)


def prepare():
    os.umask(0o022)
    if os.path.lexists(READY):
        os.unlink(READY)
    wipe_foreign()
    if not os.path.isdir(OWN):
        os.mkdir(OWN)
    if left := len(os.listdir(OUT)) - 1:
        raise NotClean(f"в папке итога осталось чужое, записей: {left}")
    job = current_job()
    for name in os.listdir(OWN):
        path = f"{OWN}/{name}"
        if not os.path.isdir(path):
            os.unlink(path)  # недописанная отметка ready.new: контейнер убили посреди записи
        elif name != job:
            wipe_own(path)
    if job and os.path.isdir(f"{OWN}/{job}"):
        # Задание уже брали, а итога нет: контейнер упал посреди работы. Второй раз код не запускается.
        if not os.path.exists(f"{OWN}/{job}/result.json"):
            put_result(job, "failed")
        wait_taken(job)
    put(READY, b"")


def wait_job():
    while True:
        if job := current_job():
            if not os.path.isdir(f"{OWN}/{job}"):
                return job
        idle = time.monotonic() - START
        if idle > IDLE_SECONDS:
            leave()
        time.sleep(0.05 if idle < 60 else 0.2)


def limit():
    resource.setrlimit(resource.RLIMIT_AS, (MEMORY, MEMORY))
    resource.setrlimit(resource.RLIMIT_NPROC, (PROCESSES, PROCESSES))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))


class Text:
    """Вывод кода: начало до предела, остальное читается и выбрасывается."""

    def __init__(self, pipe):
        self.pipe, self.kept, self.cut = pipe, bytearray(), False
        os.set_blocking(pipe.fileno(), False)

    def read(self):
        """False — поток закрыт."""
        try:
            chunk = os.read(self.pipe.fileno(), 65536)
        except BlockingIOError:
            return True
        room = TEXT_MAX - len(self.kept)
        self.cut = self.cut or len(chunk) > room
        self.kept += chunk[:room]
        return bool(chunk)

    def drain(self):
        """Дочитать то, что уже в трубе. Код к этому времени остановлен."""
        while self.read_more():
            pass

    def read_more(self):
        before = len(self.kept)
        return self.read() and len(self.kept) > before

    def text(self):
        return self.kept.decode(errors="replace")


class Requests:
    """Запросы данных: соединение от кода → файл requests/<n>.json → answers/<n>.json от Системы → путь к ответу."""

    def __init__(self, job, selector):
        self.job, self.selector, self.count = job, selector, 0
        self.reading, self.waiting = {}, {}
        os.mkdir(f"{OWN}/{job}/requests")
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.bind(SOCKET)
        os.chmod(SOCKET, 0o666)
        self.server.listen(LINKS_MAX)
        self.server.setblocking(False)
        selector.register(self.server, selectors.EVENT_READ, self.accept)

    def accept(self):
        link, _ = self.server.accept()
        link.setblocking(False)
        if len(self.reading) + len(self.waiting) >= LINKS_MAX:
            return self.reply(link, error="too many requests at once")
        self.reading[link] = bytearray()
        self.selector.register(link, selectors.EVENT_READ, lambda: self.read(link))

    def read(self, link):
        try:
            chunk = link.recv(65536)
        except OSError:
            chunk = b""
        body = self.reading[link]
        body += chunk
        if chunk and len(body) <= REQUEST_BYTES:
            return
        self.selector.unregister(link)
        del self.reading[link]
        if len(body) > REQUEST_BYTES:
            return self.reply(link, error="the request is too large")
        if self.count >= REQUESTS_MAX:
            return self.reply(link, error="too many requests in one run")
        put(f"{OWN}/{self.job}/requests/{self.count}.json", bytes(body))
        self.waiting[self.count] = link
        self.count += 1

    def pass_answers(self):
        for number, link in list(self.waiting.items()):
            path = f"{IN}/job-{self.job}/answers/{number}.json"
            if os.path.exists(path):
                del self.waiting[number]
                os.truncate(f"{OWN}/{self.job}/requests/{number}.json", 0)
                self.reply(link, path=path)

    @staticmethod
    def reply(link, **note):
        try:
            link.sendall(json.dumps(note).encode())
        except OSError:
            pass
        link.close()


def collect(job):
    """Забрать файлы из out. Возвращает (файлы, сколько пропущено) или None, если итог больше предела."""
    if os.path.islink(RESULTS) or not os.path.isdir(RESULTS):
        return [], 0
    as_code(f"chmod -R a+rX {RESULTS}")
    found, skipped, total = [], 0, 0
    for name in sorted(os.listdir(RESULTS)):
        path = f"{RESULTS}/{name}"
        # Код уже остановлен, между проверкой и открытием файл никто не подменит.
        info = os.lstat(path)
        if not stat.S_ISREG(info.st_mode):
            skipped += 1
            continue
        total += info.st_size
        if total > FILES_BYTES or len(found) == FILES_MAX:
            return None
        with open(path, "rb") as source, open(f"{OWN}/{job}/f{len(found)}", "wb") as target:
            shutil.copyfileobj(source, target, MB)
        found.append({"name": os.fsencode(name).decode(errors="replace"), "size": info.st_size})
    return found, skipped


def run(job):
    folder = f"{IN}/job-{job}"
    os.unlink(READY)
    os.mkdir(f"{OWN}/{job}")
    put(f"{OWN}/{job}/claimed", b"")
    signal.alarm(LIFE_SECONDS)
    selector = selectors.DefaultSelector()
    requests = Requests(job, selector)
    began = time.monotonic()
    code = subprocess.Popen(
        [sys.executable, "-I", "-B", "/sandbox/boot.py", folder],
        user=CODE_USER, group=CODE_USER, extra_groups=[], umask=0o022, env=ENV, cwd="/tmp", preexec_fn=limit,
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    out, err = Text(code.stdout), Text(code.stderr)
    for text in (out, err):
        selector.register(text.pipe, selectors.EVENT_READ, lambda text=text: text.read() or selector.unregister(text.pipe))

    status = None
    while status is None:
        for key, _ in selector.select(0.02):
            key.data()
        requests.pass_answers()
        if (exit_code := code.poll()) is not None:
            status = "ok" if exit_code == 0 else "memory" if exit_code == OUT_OF_MEMORY else "error"
        elif time.monotonic() - began > RUN_SECONDS:
            status = "time"
        elif not os.path.isdir(folder):
            leave()  # Система убрала задание: «Стоп»
    spent = round((time.monotonic() - began) * 1000)

    kill_code()
    out.drain()
    err.drain()
    wipe_foreign()
    more = {"ms": spent}
    if status == "ok":
        collected = collect(job)
        if collected is None:
            status = "output"
        else:
            more["files"], more["skipped"] = collected
    if status in ("ok", "error"):
        more.update(stdout=out.text(), stderr=err.text(), stdoutCut=out.cut, stderrCut=err.cut)
    put_result(job, status, **more)
    wait_taken(job)


def main():
    for name in (signal.SIGTERM, signal.SIGINT):
        signal.signal(name, lambda *_: os._exit(0))
    signal.signal(signal.SIGALRM, lambda *_: os._exit(3))
    prepare()
    run(wait_job())
    leave()


if __name__ == "__main__":
    try:
        main()
    except NotClean as error:
        print(f"исполнитель: {error}", file=sys.stderr, flush=True)
        leave(1)
    except Exception as error:  # итог Система увидит как failed; в журнал только вид ошибки: в тексте бывают имена файлов
        print(f"исполнитель: {type(error).__name__}", file=sys.stderr, flush=True)
        leave(1)
