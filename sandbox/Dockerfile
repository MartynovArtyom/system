# Песочница (карточка 6.64, #369): среда, где исполняется код, написанный агентом или шагом процесса.
# Собирается на сервере из одобренной версии, как и образ system. Каким обязан быть сервис — ops/server/README.md.
# Пакеты закреплены версией и хешем, только готовые сборки: код из чужих пакетов при сборке не выполняется.
FROM python:3.14-slim@sha256:6d1ef73b35eb9aa9e2e268517bc82e2e8ec7a74dbac397b46c70b020331084d0
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --no-deps --require-hashes --only-binary :all: --root-user-action ignore -r /tmp/requirements.txt \
 && pip check \
 && pip uninstall -y --root-user-action ignore pip \
 && rm /tmp/requirements.txt \
 && find / -xdev -type f -perm /6000 -exec chmod a-s {} +
COPY system_data.py /usr/local/lib/python3.14/site-packages/system_data.py
COPY runner.py boot.py /sandbox/
CMD ["python", "-I", "-B", "/sandbox/runner.py"]
