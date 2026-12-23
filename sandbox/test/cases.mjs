// Запускает sandbox/test/run.sh внутри контейнера system. По порядку: некоторые проверки смотрят на след предыдущей.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { createSandbox } from './sandbox.mjs';

const faults = [];
const sandbox = createSandbox({ log: (message) => faults.push(message) });
const run = (code, more = {}) => sandbox.run({ personId: 'p', code, ...more });
const out = async (code, more) => {
  const result = await run(code, more);
  assert.equal(result.status, 'ok', JSON.stringify(result));
  return result.stdout.text.trim();
};

test('первый запуск: код, вывод, файл; имена папок in и out', async () => {
  const began = Date.now();
  const result = await run('import os\nprint(open("in/имя файла.txt").read(), os.getuid(), os.getcwd())\nopen("out/итог.txt","w").write("готово")', {
    files: [{ name: 'имя файла.txt', data: Buffer.from('привет') }],
  });
  console.log(`  от постановки до итога ${Date.now() - began} мс, код ${result.ms} мс`);
  assert.equal(result.stdout?.text, 'привет 10001 /tmp\n');
  assert.deepEqual(result.files.map((f) => [f.name, f.data.toString()]), [['итог.txt', 'готово']]);
});

test('второй запуск следа первого не видит', async () => {
  assert.equal(await out('import os\nprint(sorted(os.listdir("/tmp")), os.listdir("in"), os.listdir("/out/r") != [])'), "['.system-data', 'in', 'out'] [] True");
});

test('большая таблица и Excel: сумма по отделам, книга с формулой', async () => {
  let csv = 'dept,sum\n';
  for (let i = 0; i < 1_000_000; i++) csv += `d${i % 7},${i}\n`;
  const result = await run(
    'import pandas as pd\nt=pd.read_csv("in/t.csv").groupby("dept")["sum"].sum()\nprint(int(t.sum()))\n' +
      't.to_frame().to_excel("out/a.xlsx", engine="xlsxwriter")\nimport openpyxl\nprint(openpyxl.load_workbook("out/a.xlsx").active["B2"].value == int(t["d0"]))',
    { files: [{ name: 't.csv', data: Buffer.from(csv) }] },
  );
  console.log(`  ${(csv.length / 1e6).toFixed(0)} МБ, код ${result.ms} мс`);
  assert.equal(result.stdout?.text, '499999500000\nTrue\n', JSON.stringify(result));
  assert.equal(result.files[0].data.subarray(0, 2).toString(), 'PK');
});

test('сети нет', async () => {
  assert.equal(await out(
    'import socket\nprint([n for _,n in socket.if_nameindex()])\n' +
      'for a in ("1.1.1.1","127.0.0.1"):\n  try: socket.create_connection((a,80),2); print("есть")\n  except OSError: print("отказ")',
  ), "['lo']\nотказ\nотказ");
});

test('прав нет: вход, корень и папка исполнителя закрыты на запись, исполнителя не остановить, setuid-программ нет', async () => {
  assert.equal(await out(`
import os, glob, subprocess
def no(f):
  try: f(); return "вышло"
  except OSError: return "отказ"
own=glob.glob("/out/r/*")[0]
print(no(lambda: open("/in/x","w")), no(lambda: open("/x","w")), no(lambda: open("/sandbox/runner.py","a")),
  no(lambda: open(own+"/result.json","w")), no(lambda: os.rename("/out/r","/out/q")), no(lambda: os.unlink("/tmp/.system-data")),
  no(lambda: os.kill(1,9)), no(lambda: os.setuid(0)), no(lambda: open("/proc/1/environ").read()))
s=open("/proc/self/status").read()
print([l.split()[1] for l in s.splitlines() if l.startswith(("CapEff","CapPrm","NoNewPrivs"))])
print(subprocess.run("find / -xdev -perm /6000 -type f 2>/dev/null",shell=True,capture_output=True,text=True).stdout)
`), `${Array(9).fill('отказ').join(' ')}\n['0000000000000000', '0000000000000000', '1']`);
});

test('ошибка в коде: причина видна, файлов нет', async () => {
  const result = await run('print("до")\nopen("out/a","w").write("x")\n{}["нет"]');
  assert.equal(result.status, 'error');
  assert.match(result.stderr.text, /code\.py", line 3[\s\S]*KeyError: 'нет'/);
  assert.equal(result.files, undefined);
});

test('бесконечный цикл: time, без вывода', async () => {
  assert.deepEqual(await run('print("сумма 17", flush=True)\nwhile True: pass'), { status: 'time' });
});

test('память: 3 ГБ', async () => {
  assert.deepEqual(await run('import numpy\nnumpy.ones(3*1024**3, dtype="u1")'), { status: 'memory' });
});

test('память всего контейнера, много процессов: контейнер снят, второй раз код не запускается', async () => {
  const result = await run('import os,time\nfor i in range(4): os.fork()\nx=bytearray(500*1024*1024)\nfor i in range(0,len(x),4096): x[i]=1\ntime.sleep(5)');
  console.log(`  ${JSON.stringify(result).slice(0, 200)}`);
  assert.ok(['failed', 'memory', 'error'].includes(result.status));
});

test('размножение процессов остановлено, после запуска никого не осталось', async () => {
  const n = Number(await out(`
import os,time
n=0
try:
  while n<3000:
    if os.fork()==0:
      time.sleep(50); os._exit(0)
    n+=1
except OSError: pass
print(n)`));
  console.log(`  процессов ${n}`);
  assert.ok(n <= 64);
});

test('фоновый процесс не держит запуск', async () => {
  const result = await run('import os,time\nif os.fork()==0:\n  time.sleep(50)\nprint("всё")');
  assert.equal(result.status, 'ok');
  assert.ok(result.ms < 5000);
});

test('временные файлы: место кончается на пределе', async () => {
  const n = Number(await out('n=0\ntry:\n  with open("big","wb") as f:\n    while True: f.write(b"x"*2**20); n+=1\nexcept OSError: pass\nprint(n)'));
  console.log(`  ${n} МБ`);
  assert.ok(n > 200 && n <= 256);
});

test('итог больше 60 МБ и больше 50 файлов: output', async () => {
  assert.deepEqual(await run('open("out/a","wb").write(b"x"*(61*2**20))'), { status: 'output' });
  assert.deepEqual(await run('for i in range(51): open(f"out/{i}","w")'), { status: 'output' });
});

test('итог 60 МБ проходит, хотя код занял всю папку обмена', async () => {
  const result = await run(
    'import os\nos.makedirs("/out/мусор/a/b")\ntry:\n  with open("/out/мусор/a/b/f","wb") as f:\n    while True: f.write(b"x"*2**20)\nexcept OSError: pass\n' +
      'os.chmod("/out/мусор/a",0)\nopen("/out/.скрыто","w").write("x")\nopen("out/a","wb").write(b"y"*(60*2**20))',
  );
  assert.equal(result.status, 'ok', JSON.stringify(result));
  assert.equal(result.files[0].data.length, 60 * 2 ** 20);
});

test('код забил папку итога файлами до предела: итог на месте', async () => {
  const began = Date.now();
  const result = await run('import os\nn=0\ntry:\n  while True:\n    os.close(os.open(f"/out/{n}",os.O_CREAT|os.O_WRONLY,0)); n+=1\nexcept OSError: pass\nprint(n)');
  console.log(`  ${JSON.stringify(result).slice(0, 80)}, ${Date.now() - began} мс`);
  assert.equal(result.status, 'ok');
  assert.equal(await out('print(1)'), '1');
  assert.ok(Date.now() - began < 45_000);
});

test('после этого в папке итога чужого нет', async () => {
  assert.equal(await out('import os\nprint(os.listdir("/out"), len(os.listdir("/out/r")))'), "['r'] 1");
  assert.deepEqual(await readdir('/var/lib/system/sandbox/in'), []);
});

test('код подбрасывает ссылки, канал, папку и закрытый файл: ссылки не раскрыты', async () => {
  const result = await run(`
import os
os.symlink("/etc/passwd","out/a"); os.symlink("/out/r","out/b"); os.mkfifo("out/c"); os.mkdir("out/d")
open("out/e","w").write("моё"); os.chmod("out/e",0)
for p in ("/out/result.json","/out/job"): os.symlink("/etc/hostname",p)`);
  assert.equal(result.status, 'ok', JSON.stringify(result));
  assert.deepEqual(result.files.map((f) => [f.name, f.data.toString()]), [['e', 'моё']]);
  assert.equal(result.skipped, 4);
});

test('код подменил саму папку out ссылкой', async () => {
  const result = await run('import os\nos.rmdir("out"); os.symlink("/etc","out")');
  assert.deepEqual([result.status, result.files], ['ok', []]);
});

test('вывод больше предела: начало и пометка', async () => {
  const result = await run('import sys\nfor i in range(200000): print("строка", i)\nsys.stderr.buffer.write(b"\\xff\\xfe")');
  assert.equal(result.status, 'ok');
  assert.equal(result.stdout.cut, true);
  assert.ok(result.stdout.text.startsWith('строка 0\n') && result.stdout.text.length < 200_000);
  assert.equal(result.stderr.text, '\ufffd\ufffd');
});

test('запрос данных: 201 подряд, последний получает отказ; из процессов; без обработчика', async () => {
  const text = await out(`
import time
from system_data import request, DataError
t=[]
for i in range(200):
  a=time.monotonic(); assert request("эхо",{"i":i})=={"i":i}; t.append(time.monotonic()-a)
try: request("эхо")
except DataError as e: print(e)
t.sort(); print(round(t[100]*1000), round(t[-1]*1000))`, { onRequest: async ({ params }) => params });
  console.log(`  медиана и худший, мс: ${text.split('\n')[1]}`);
  assert.equal(text.split('\n')[0], 'too many requests in one run');
});

test('запрос данных: из нескольких процессов, большой запрос, большой ответ, отказ без подробностей', async () => {
  const onRequest = async ({ name, params }) => {
    if (name === 'бум') throw new Error('пароль');
    return name === 'много' ? 'x'.repeat(7_000_000) : params * 2;
  };
  assert.equal(await out(`
from concurrent.futures import ThreadPoolExecutor
from system_data import request, DataError
with ThreadPoolExecutor(8) as p: print(list(p.map(lambda i: request("вдвое", i), range(20))) == [i*2 for i in range(20)])
print(len(request("много")))
for a in (("бум",),("вдвое","x"*70000)):
  try: request(*a)
  except (DataError, OSError) as e: print(type(e).__name__, e)`, { onRequest }), 'True\n7000000\nDataError the System could not get this data\nDataError the request is too large');
  assert.match((await run('from system_data import request\nrequest("a")')).stderr.text, /DataError: no connections are available/);
});

test('«Стоп»: запуск кончается сразу, следующий идёт на чистой среде', async () => {
  // Прошлый контейнер доживает до 10 с, поэтому запуск начнётся не сразу: «Стоп» приходит уже во время работы кода.
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 12_000);
  const began = Date.now();
  assert.deepEqual(await run('import time\ntime.sleep(50)', { signal: stop.signal }), { status: 'stopped' });
  assert.ok(Date.now() - began < 13_000);
  assert.equal(await out('print("дальше")'), 'дальше');
});

test('после «Стоп» прошлый код не видит входа следующего запуска: пять пар', async () => {
  // Код пишет, что увидел, прямо в папку итога: её стирает уже следующий контейнер, до этого успеваем прочесть.
  const spy = `
import os
mine=os.path.dirname(os.path.realpath("in"))
print("готов", flush=True)
while True:
  for n in os.listdir("/in"):
    if n.startswith("job-") and "/in/"+n != mine or n.startswith(".new-"):
      open("/out/увидел","w").write(n)`;
  let seen = '';
  for (let i = 0; i < 5; i++) {
    const stop = new AbortController();
    const first = run(spy, { signal: stop.signal });
    while ((await readdir('/var/lib/system/sandbox/in')).every((n) => !n.startsWith('job-'))) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 1500));
    stop.abort();
    const next = run('print(1)', { personId: 'другой', files: [{ name: 'a', data: Buffer.alloc(5_000_000) }] });
    let done = false;
    void next.finally(() => (done = true));
    while (!done) {
      seen += await readFile('/var/lib/system/sandbox/out/увидел', 'utf8').catch(() => '');
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.deepEqual([(await first).status, (await next).status], ['stopped', 'ok']);
  }
  assert.equal(seen, '');
});

test('за всё время Система не увидела ни одного испорченного итога', () => {
  console.log(`  ${JSON.stringify(faults)}`);
  assert.deepEqual(faults, []);
});
