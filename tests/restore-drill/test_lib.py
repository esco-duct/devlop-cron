"""restore_drill_lib.py の単体試験(にせのデータだけ)。最後の行に 'RESULT ok=N NG=N' を出す。"""
import os
import subprocess
import sys
import tempfile
import unittest

LIB = os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "restore_drill_lib.py")


def run(*args):
    p = subprocess.run([sys.executable, "-I", LIB, *args], capture_output=True, text=True)
    return p.returncode, dict(l.split("=", 1) for l in p.stdout.splitlines() if "=" in l)


TOC = """;
; Archive created at 2026-12-27
1; 1259 1 TABLE public drill_a x
2; 1259 2 TABLE public hr_sample_one x
3; 0 0 TABLE DATA public hr_sample_one x
4; 1259 3 SEQUENCE public hr_sample_one_id_seq x
5; 1255 4 FUNCTION public hr_sample_fn() x
6; 2606 5 CONSTRAINT public drill_a drill_a_pkey x
7; 1259 6 INDEX public drill_a_idx x
8; 2606 7 FK CONSTRAINT public drill_b drill_b_fk x
"""


class T(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="rdl.")

    def f(self, name, text):
        p = os.path.join(self.d, name)
        with open(p, "w") as fh:
            fh.write(text)
        return p

    def test_toc_hr(self):
        rc, kv = run("toc", self.f("t", TOC))
        self.assertEqual((rc, kv["readable"], kv["hr_stop"], kv["hr_other"]), (0, "1", "3", "1"))
        self.assertEqual((kv["tables"], kv["constraints"], kv["indexes"], kv["fks"]), ("2", "1", "1", "1"))

    def test_toc_only_function(self):
        rc, kv = run("toc", self.f("t", "1; 1259 1 TABLE public a x\n2; 1255 4 FUNCTION public hr_sample_fn() x\n"))
        self.assertEqual((kv["hr_stop"], kv["hr_other"]), ("0", "1"))

    def test_toc_unreadable(self):
        rc, kv = run("toc", self.f("t", "garbage\n"))
        self.assertEqual((rc, kv["readable"]), (3, "0"))

    def test_sqlstate(self):
        rc, kv = run("sqlstate", self.f("s", "42704 ERROR:  x\n42704 ERROR:  y\n23503 ERROR:  z\n00000 LOG:  q\n01000 WARNING:  w\n"))
        self.assertEqual((kv["errors"], kv["warnings"], kv["code_42704"], kv["code_23503"]), ("3", "1", "2", "1"))

    def test_compare(self):
        rc, kv = run("compare", self.f("p", "a\t3\nb\t2\nc\t5\n"), self.f("c", "a\t3\nc\t0\n"))
        self.assertEqual((kv["missing"], kv["emptied"], kv["missing_rank"], kv["emptied_rank"]), ("1", "1", "2", "3"))

    def test_compare_null_never_zero(self):
        rc, kv = run("compare", self.f("p", "a\t3\n"), self.f("c", "a\t\\N\n"))
        self.assertEqual(kv["emptied"], "0")  # 数えられない表を「0 行」とは扱わない(別に不合格にする)

    def test_classify(self):
        self.assertEqual(run("classify", "restore", "42704,58P01")[1]["class"], "env")
        self.assertEqual(run("classify", "restore", "42704,23503")[1]["class"], "suspect")
        self.assertEqual(run("classify", "restore", "XX999")[1]["class"], "suspect")
        self.assertEqual(run("classify", "restore", "")[1]["class"], "suspect")
        self.assertEqual(run("classify", "restore", "22P02")[1]["class"], "suspect")

    def test_pick(self):
        out = os.path.join(self.d, "o")
        lst = "x-20261220.dump\t10\nx-20261227.dump\t20\nx-20261213.dump\t5\nnote.txt\t1\nother-x-20261230.dump\t9\nx-20261230.dump.bak\t9\n"
        rc, kv = run("pick", self.f("l", lst), out, "x-")
        self.assertEqual((rc, kv["cur_date"], kv["prev_date"]), (0, "20261227", "20261220"))
        p = subprocess.run([sys.executable, "-I", LIB, "pick", self.f("l2", lst), out, "x-"], capture_output=True, text=True)
        self.assertNotIn("x-2026", p.stdout)

    def test_pick_needs_two(self):
        rc, kv = run("pick", self.f("l", "x-20261227.dump\t20\nx-20261227.dump\t20\n"), os.path.join(self.d, "o"), "x-")
        self.assertEqual((rc, kv["found"]), (4, "1"))

    def test_pick_exact_prefix_only(self):
        # 頭が違う別の控え(末尾だけ同じ)は選ばない
        rc, kv = run("pick", self.f("l", "y-20261227.dump\t20\ny-20261220.dump\t20\n"), os.path.join(self.d, "o"), "x-")
        self.assertEqual((rc, kv["found"]), (4, "0"))

    def test_ext_stop(self):
        toc = "1; 1259 1 TABLE public a x\n2; 1 2 SERVER - srv x\n3; 1 3 USER MAPPING - um x\n4; 1 4 FOREIGN TABLE public ft x\n5; 1 5 SUBSCRIPTION - sb x\n"
        rc, kv = run("toc", self.f("t", toc))
        self.assertEqual((rc, kv["ext_stop"], kv["hr_stop"]), (0, "4", "0"))
        rc, kv = run("toc", self.f("t2", "1; 1259 1 TABLE public a x\n"))
        self.assertEqual(kv["ext_stop"], "0")

    def test_restoreerr(self):
        ok = ("pg_restore: error: could not execute query: ERROR:  x\nCommand was: CREATE\n"
              "pg_restore: error: while PROCESSING TOC:\npg_restore: error: while INITIALIZING:\npg_restore: error: while FINALIZING:\n"
              "pg_restore: from TOC entry 1; 1259 1 TABLE public a x\npg_restore: warning: errors ignored on restore: 1\n")
        self.assertEqual(run("restoreerr", self.f("e1", ok))[1]["other"], "0")
        bad = ok + "pg_restore: error: unexpected end of file\n"
        self.assertEqual(run("restoreerr", self.f("e2", bad))[1]["other"], "1")
        self.assertEqual(run("restoreerr", self.f("e3", ""))[1]["other"], "0")
        self.assertEqual(run("restoreerr", os.path.join(self.d, "none"))[1]["other"], "-1")

    def test_sqlstate_empty_is_normal(self):
        rc, kv = run("sqlstate", self.f("s0", ""))
        self.assertEqual((rc, kv["parsed"], kv["errors"], kv["warnings"]), (0, "1", "0", "0"))

    def test_sqlstate_unreadable_is_not_zero(self):
        rc, kv = run("sqlstate", os.path.join(self.d, "none"))
        self.assertEqual((rc, kv["parsed"]), (3, "0"))
        self.assertNotIn("errors", kv)

    def test_sqlstate_counts(self):
        rc, kv = run("sqlstate", self.f("s1", "23503 ERROR:  x\n42704 ERROR:  y\n01000 WARNING:  z\nplain line\n"))
        self.assertEqual((rc, kv["parsed"], kv["errors"], kv["warnings"], kv["code_23503"]), (0, "1", "2", "1", "1"))

    def test_restoreerr_unreadable_rc(self):
        rc, kv = run("restoreerr", os.path.join(self.d, "none"))
        self.assertEqual((rc, kv["other"]), (3, "-1"))

    def test_compare_parsed(self):
        a = self.f("pa", "t1\t5\nt2\t3\n")
        b = self.f("pb", "t1\t0\n")
        rc, kv = run("compare", a, b)
        self.assertEqual((rc, kv["parsed"], kv["missing"], kv["emptied"]), (0, "1", "1", "1"))

    def test_compare_unreadable_or_broken(self):
        rc, kv = run("compare", os.path.join(self.d, "none"), self.f("pb", "t1\t0\n"))
        self.assertEqual((rc, kv["parsed"]), (3, "0"))
        rc, kv = run("compare", self.f("pa", "t1\tabc\n"), self.f("pb", "t1\t0\n"))
        self.assertEqual((rc, kv["parsed"]), (3, "0"))

    def test_age(self):
        self.assertEqual(run("age", "20261227", "20261229")[1]["days"], "2")
        self.assertEqual(run("age", "20261227", "20270110")[1]["days"], "14")
        self.assertEqual(run("age", "20261227", "20261226")[1]["days"], "-1")
        self.assertEqual(run("age", "bad", "20261226")[1]["days"], "-999")


if __name__ == "__main__":
    r = unittest.main(exit=False, verbosity=0, argv=["x"]).result
    n = r.testsRun
    bad = len(r.failures) + len(r.errors)
    print("RESULT ok=%d NG=%d" % (n - bad, bad))
    sys.exit(1 if bad else 0)
