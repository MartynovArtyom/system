"""Запускает код уже от непривилегированного пользователя. Рядом с кодом две папки: in (файлы задания) и out (итог)."""
import os
import runpy
import sys
import traceback

OUT_OF_MEMORY = 87

job = sys.argv[1]
os.mkdir("/tmp/out")
os.symlink(f"{job}/files", "/tmp/in")
os.chdir("/tmp")
sys.argv = ["code.py"]
try:
    runpy.run_path(f"{job}/code.py", run_name="__main__")
except MemoryError:
    traceback.print_exc()
    sys.stderr.flush()
    os._exit(OUT_OF_MEMORY)
