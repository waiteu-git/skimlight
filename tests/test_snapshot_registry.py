import json
import tempfile
import unittest
from pathlib import Path

from ruleaudit import registry, snapshot

FIX = Path(__file__).parent / "fixtures" / "registry.fictional.json"


class HtmlTest(unittest.TestCase):
    def test_hidden_and_scripts_dropped(self):
        html = '<html><head><title>x</title></head><body><p>見える文</p><script>var a="隠す"</script>' \
               '<div style="display: none">隠す</div><span aria-hidden="true">隠す</span><p>次の段落</p></body></html>'
        t = snapshot.html_to_text(html)
        self.assertEqual(t, "見える文\n次の段落")

    def test_url_check_rejects_non_public(self):
        for url in ("http://example.com/", "https://127.0.0.1/", "https://localhost/", "https://user:pw@example.com/",
                    "https://example.com:8443/", "https://host.local/"):
            with self.assertRaises(snapshot.FetchError):
                snapshot._check_url(url)

    def test_store_dedupes_same_text(self):
        with tempfile.TemporaryDirectory() as d:
            a = snapshot.store(Path(d), "s", "S1", "https://e.invalid/", "file", "本文")
            b = snapshot.store(Path(d), "s", "S1", "https://e.invalid/", "file", "本文")
            self.assertEqual(a.text_path, b.text_path)
            self.assertEqual(len(snapshot.history(Path(d), "s", "S1")), 1)


class RegistryTest(unittest.TestCase):
    def test_find_and_card(self):
        recs = registry.load_records(FIX)
        self.assertEqual([registry.psid(r) for r in registry.find(recs, age=5)], ["FICT-0001"])
        self.assertEqual([registry.psid(r) for r in registry.find(recs, area="999998")], ["FICT-0002"])
        card = registry.to_card(recs[0], "fict", "2026-10-12")
        self.assertIn("クリエイティブ・コモンズ・ライセンス表示4.0国際", card["attribution"])
        # カードの S1 の引用は、決まった規則で作った控えの本文に必ず在る
        from ruleaudit.quotes import match_quote

        text = registry.render(recs[0])
        for r in card["requirements"]:
            if r["source"] == "S1":
                self.assertTrue(match_quote(r["quote"], text).ok, r)

    def test_wrapped_shape(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "w.json"
            p.write_text(json.dumps({"data": json.loads(FIX.read_text(encoding="utf-8"))}, ensure_ascii=False), encoding="utf-8")
            self.assertEqual(len(registry.load_records(p)), 2)


if __name__ == "__main__":
    unittest.main()


class TrimTest(unittest.TestCase):
    def test_trim_and_missing_marker(self):
        t = "見出し\n▼概要\n本文\n関連するイベント\n広告"
        self.assertEqual(snapshot.trim(t, "▼概要", "関連するイベント"), ("▼概要\n本文", []))
        kept, warns = snapshot.trim(t, "無い目印", "")
        self.assertEqual(kept, t)
        self.assertTrue(warns)


class MovedRootTest(unittest.TestCase):
    def test_text_path_follows_moved_directory(self):
        import shutil

        with tempfile.TemporaryDirectory() as d:
            a, b = Path(d) / "a", Path(d) / "b"
            snapshot.store(a, "s", "S1", "https://e.invalid/", "file", "本文")
            shutil.move(str(a), str(b))
            m = snapshot.latest_meta(b, "s", "S1")
            self.assertTrue(m.text_path.startswith(str(b)))
            self.assertEqual(Path(m.text_path).read_text(encoding="utf-8"), "本文")


def _card(subject_id="x", source_id="S1"):
    return {"id": subject_id, "title": "x", "category": "contest",
            "sources": [{"id": source_id, "url": "https://e.invalid/", "method": "get"}],
            "requirements": [{"id": "R1", "kind": "資格", "topic": "t", "source": source_id, "quote": "十分に長い引用の文です"}]}


class IdTest(unittest.TestCase):
    """ID は控えの保存先の path になる。path の区切り・.. ・絶対 path を、カードを読む時点で止める。"""

    BAD = ["../x", "../../x", "/tmp/x", "a/b", "a\\b", "..", "a..b", ".hidden", "-x", "_x", "", " ", "a b", "x\n", "日本語", "a" * 65, 123, None]
    GOOD = ["x", "s", "fict", "S1", "S2", "deploy-now_2026.v2", "0a", "a" * 64]

    def _load(self, card):
        from ruleaudit import cards

        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "card.json"
            p.write_text(json.dumps(card, ensure_ascii=False), encoding="utf-8")
            return cards.load(p)

    def test_card_with_unsafe_id_is_rejected(self):
        from ruleaudit import cards

        for bad in self.BAD:
            with self.subTest(subject=bad), self.assertRaises(cards.CardError):
                self._load(_card(subject_id=bad))
            with self.subTest(source=bad), self.assertRaises(cards.CardError):
                self._load(_card(source_id=bad))

    def test_plain_ids_still_load(self):
        for good in self.GOOD:
            with self.subTest(id=good):
                s = self._load(_card(subject_id=good, source_id=good))
                self.assertEqual((s.id, s.sources[0].id), (good, good))
        # レジストリから作るカード（fixture）の ID も通る
        card = registry.to_card(registry.load_records(FIX)[0], "fict", "2026-10-12")
        self.assertEqual([s.id for s in self._load(card).sources], ["S1", "S2"])

    def test_store_never_writes_outside_root(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / "root" / "snapshots"
            for subject, source in (("../x", "S1"), ("s", "../x"), (str(Path(d) / "abs"), "S1"), ("s", str(Path(d) / "abs")), ("a/b", "S1")):
                with self.subTest(subject=subject, source=source):
                    with self.assertRaises(snapshot.FetchError):
                        snapshot.store(root, subject, source, "https://e.invalid/", "file", "本文")
                    with self.assertRaises(snapshot.FetchError):
                        snapshot.history(root, subject, source)
            # 置き場の外には何も作られていない
            self.assertEqual([p for p in Path(d).rglob("*") if "snapshots" not in p.parts and p.name != "root"], [])
            snapshot.store(root, "s", "S1", "https://e.invalid/", "file", "本文")
            self.assertEqual(len(snapshot.history(root, "s", "S1")), 1)

    def test_registry_card_refuses_unsafe_subject_id(self):
        import contextlib
        import io

        from ruleaudit import cli

        with tempfile.TemporaryDirectory() as d:
            base = ["--subjects", str(Path(d) / "subjects"), "--cache", str(Path(d) / "cache"), "registry", "card", str(FIX), "FICT-0001"]
            for bad in ("../x", str(Path(d) / "abs"), "a/b"):
                with self.subTest(subject_id=bad), self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
                    cli.main(base + [bad])
            # カードも控えも作られていない
            self.assertEqual(list(Path(d).rglob("*.json")), [])
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(cli.main(base + ["fict"]), 0)
            self.assertTrue((Path(d) / "subjects" / "fict.json").is_file())


class AddressTest(unittest.TestCase):
    """IPv4 を包んだ IPv6 は、中の IPv4 でも判定する（名前解決はしない・通信しない）。"""

    PRIVATE = ["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.1.1", "::1", "::", "fe80::1", "fd00::1", "2001:db8::1",
               "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", "64:ff9b::10.0.0.1",  # NAT64
               "::ffff:127.0.0.1", "::ffff:a9fe:a9fe", "::ffff:10.0.0.1",  # IPv4-mapped
               "::7f00:1", "::127.0.0.1", "::10.0.0.1", "0:0:0:0:0:0:a9fe:a9fe",  # IPv4 互換
               "::ffff:0:7f00:1", "::ffff:0:10.0.0.1"]  # IPv4-translated
    PUBLIC = ["8.8.8.8", "133.130.34.142", "2606:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "64:ff9b::808:808"]

    def test_wrapped_ipv4_is_judged_by_inner_address(self):
        import ipaddress

        for ip in self.PRIVATE:
            self.assertFalse(snapshot._is_public_ip(ipaddress.ip_address(ip)), ip)
        for ip in self.PUBLIC:
            self.assertTrue(snapshot._is_public_ip(ipaddress.ip_address(ip)), ip)

    def test_url_check_rejects_wrapped_private_address(self):
        import socket
        from unittest import mock

        def resolved(*ips):
            return [(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", (ip, 443)) for ip in ips]

        for ip in ("64:ff9b::7f00:1", "::ffff:0:7f00:1", "::7f00:1", "::ffff:169.254.169.254"):
            with self.subTest(ip=ip), mock.patch.object(snapshot.socket, "getaddrinfo", return_value=resolved(ip)):
                with self.assertRaises(snapshot.FetchError):
                    snapshot._check_url("https://example.com/")
        # 公開のアドレスに混ざっていても止める
        with mock.patch.object(snapshot.socket, "getaddrinfo", return_value=resolved("8.8.8.8", "64:ff9b::7f00:1")):
            with self.assertRaises(snapshot.FetchError):
                snapshot._check_url("https://example.com/")
        # 負の対照：公開のアドレスだけなら通る
        with mock.patch.object(snapshot.socket, "getaddrinfo", return_value=resolved("8.8.8.8", "2606:4700::1111")):
            self.assertEqual(snapshot._check_url("https://example.com/").hostname, "example.com")
