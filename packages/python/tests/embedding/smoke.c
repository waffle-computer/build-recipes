#define PY_SSIZE_T_CLEAN
#include <Python.h>
#include <pthread.h>
#include <stdio.h>

enum { C_THREADS = 2 };

static const char SCRIPT[] =
    "import collections, dis, json, re, sys, sysconfig, threading\n"
    "import bz2, decimal, gzip, hashlib, sqlite3, xml.parsers.expat, zlib\n"
    "barrier = threading.Barrier(2)\n"
    "ident = {}\n"
    "def work(index):\n"
    "    barrier.wait()\n"
    "    ident[index] = threading.get_ident()\n"
    "threads = [threading.Thread(target=work, args=(i,)) for i in range(2)]\n"
    "for thread in threads: thread.start()\n"
    "for thread in threads: thread.join()\n"
    "database = sqlite3.connect('/tmp/smoke.db')\n"
    "with database: database.execute('CREATE TABLE item AS SELECT 7 AS value')\n"
    "code = compile(\"x if y else ''\", '<driver>', 'eval')\n"
    "parser = xml.parsers.expat.ParserCreate()\n"
    "parser.Parse('<a/>', True)\n"
    "print(json.dumps({\n"
    "    'version': sys.version.split()[0],\n"
    "    'gil': sys._is_gil_enabled(),\n"
    "    'threads': len(set(ident.values()) - {threading.main_thread().ident}),\n"
    "    'alive': sum(thread.is_alive() for thread in threads),\n"
    "    'opnames': sorted({i.opname for i in dis.get_instructions(code)}),\n"
    "    'driver': [eval(code, {}, {'x': 'x', 'y': y}) for y in (True, False)],\n"
    "    'decimal': str(decimal.Decimal(1) / decimal.Decimal(8)),\n"
    "    'sha256': hashlib.sha256(b'waffle').hexdigest()[:16],\n"
    "    'gzip': gzip.decompress(gzip.compress(b'waffle' * 99)) == b'waffle' * 99,\n"
    "    'zlib': zlib.ZLIB_RUNTIME_VERSION,\n"
    "    'bz2': bz2.decompress(bz2.compress(b'waffle' * 99)) == b'waffle' * 99,\n"
    "    'sqlite': [sqlite3.sqlite_version, sqlite3.threadsafety],\n"
    "    'database': database.execute('SELECT value FROM item').fetchone()[0],\n"
    "    'counter': collections.Counter('abca').most_common(1)[0][0],\n"
    "    're': re.sub(r'(\\d+)', r'<\\1>', 'a1b22'),\n"
    "    'platform': [sys.platform, sysconfig.get_config_var('MULTIARCH')],\n"
    "}, sort_keys=True), flush=True)\n";

static void *run_with_gil(void *arg) {
  PyGILState_STATE state = PyGILState_Ensure();
  PyObject *result = PyObject_CallMethod((PyObject *)arg, "append", "k",
                                         PyThread_get_thread_ident());
  int appended = result != NULL;
  if (!appended) PyErr_Print();
  Py_XDECREF(result);
  PyGILState_Release(state);
  return appended ? arg : NULL;
}

static int join_c_threads(void) {
  PyObject *seen = PyList_New(0);
  if (!seen) return 1;
  pthread_t threads[C_THREADS];
  int started = 0;
  int failed = 0;
  Py_BEGIN_ALLOW_THREADS
  for (; started < C_THREADS; started++) {
    if (pthread_create(&threads[started], NULL, run_with_gil, seen)) break;
  }
  for (int i = 0; i < started; i++) {
    void *status = NULL;
    failed |= pthread_join(threads[i], &status) != 0 || status != seen;
  }
  Py_END_ALLOW_THREADS
  PyObject *distinct = PySet_New(seen);
  Py_DECREF(seen);
  if (!distinct) return 1;
  PyObject *main_ident = PyLong_FromUnsignedLong(PyThread_get_thread_ident());
  int discarded = main_ident ? PySet_Discard(distinct, main_ident) : -1;
  Py_XDECREF(main_ident);
  Py_ssize_t count = PySet_GET_SIZE(distinct);
  Py_DECREF(distinct);
  if (started != C_THREADS || failed || discarded != 0) return 1;
  printf("{\"cThreads\": %zd}\n", count);
  return 0;
}

static int start(int argc, char **argv) {
  PyConfig config;
  PyConfig_InitIsolatedConfig(&config);
  PyStatus status = PyConfig_SetBytesArgv(&config, argc, argv);
  if (!PyStatus_Exception(status)) status = Py_InitializeFromConfig(&config);
  PyConfig_Clear(&config);
  if (!PyStatus_Exception(status)) return 0;
  Py_ExitStatusException(status);
  return 1;
}

int main(int argc, char **argv) {
  if (start(argc, argv)) return 1;
  int failed = PyRun_SimpleString(argc > 1 ? argv[1] : SCRIPT) != 0;
  failed |= join_c_threads();
  fflush(stdout);
  failed |= Py_FinalizeEx() != 0;
  return failed;
}
