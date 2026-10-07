"""Scene-level regressions for the production batch path (not hand-picked ROIs)."""
import base64
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import urllib.error
import urllib.request

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import server
from replay_scenes import payload_for, SCENES


class SceneUnitTests(unittest.TestCase):
    def test_batch_rgb_is_converted_to_bgr(self):
        red = np.full((5, 10, 3), [255, 0, 0], dtype=np.uint8)
        class Engine:
            def text_rec(self, args):
                np.testing.assert_array_equal(args.img[0][0, 0], [0, 0, 255])
                return type('Result', (), {'txts': ('test',), 'scores': (1.0,)})()
        with patch.object(server, '_OCR_ENGINE', Engine()):
            self.assertEqual(server._recognize_scene_strips([red]), (('test',), (1.0,)))
        np.testing.assert_array_equal(red[0, 0], [255, 0, 0])

    def test_empty_recognition_does_not_call_model(self):
        with patch.object(server, '_OCR_ENGINE', None):
            self.assertEqual(server._recognize_scene_strips([]), ((), ()))
            self.assertEqual(server._batch_scene_titles([Image.new('RGB', (100, 140))]),
                             [(None, 0.0, None, 0)])


class SceneIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        server.load_oracle()
        server.load_printings()
        if not server.init_ocr():
            raise unittest.SkipTest('RapidOCR is required for scene integration tests')

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='cardscan-scene-test-')
        self.saved = server.OUT_DIR, server.HISTORY_JSON, server.HISTORY
        server.OUT_DIR = self.temp.name
        server.HISTORY_JSON = os.path.join(self.temp.name, 'history.json')
        server.HISTORY = server.ScanHistory()

    def tearDown(self):
        server.OUT_DIR, server.HISTORY_JSON, server.HISTORY = self.saved
        self.temp.cleanup()

    def test_five_card_overview_through_production_batch(self):
        filename = 'five-card-clean-scene-browser.jpg'
        raw = (ROOT / 'tests/fixtures' / filename).read_bytes()
        started = time.perf_counter()
        detected = server.detect_uploaded_scene(raw)
        self.assertEqual(len(detected['candidates']), 5)
        with Image.open(io.BytesIO(raw)) as image:
            payload = payload_for(image.convert('RGB'), detected['candidates'])
        result = server.scan_scene_batch(payload)
        actual = {r['card']['id'] for r in result['results'] if r.get('ok')}
        # Diamond Pick-Axe LCI 143 has a The List twin (plst LCI-143) with the
        # same physical footer: the cascade proves the footer and asks the
        # user instead of picking the original (2026-10-07).
        twin = '4ae30fa7-3d1d-417f-80d7-a668236cb2c1'
        choices = [r for r in result['results'] if r.get('error') == 'printing needs a choice']
        self.assertEqual(len(choices), 1, json.dumps(result, ensure_ascii=False))
        self.assertIn(twin, {c['id'] for c in choices[0]['footer_ocr']['choices']})
        self.assertIn('plst', {c['set'] for c in choices[0]['footer_ocr']['choices']})
        self.assertEqual(actual, SCENES[filename] - {twin}, json.dumps(result, ensure_ascii=False))
        self.assertEqual(result['matched'], 4)
        self.assertEqual(server.HISTORY.count(), 4)
        # Record full latency; performance assertions belong in the standalone
        # replay benchmark so scheduler load cannot conceal correctness failures.
        print(f"five-card replay: {(time.perf_counter()-started)*1000:.0f} ms; batch={result['timings']}")

    def test_http_protocol_and_batch_results(self):
        httpd = server.ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        url = f'http://127.0.0.1:{httpd.server_port}/api/scan-scene'
        try:
            request = urllib.request.Request(url, data=b'{"cards":[]}',
                                             headers={'Content-Type':'application/json'})
            with self.assertRaises(urllib.error.HTTPError) as error:
                urllib.request.urlopen(request, timeout=5)
            self.assertEqual(error.exception.code, 409)
            self.assertEqual(server.HISTORY.count(), 0)

            name = 'multi-card-scene-shifted-browser.jpg'
            raw = (ROOT/'tests/fixtures'/name).read_bytes()
            detected = server.detect_uploaded_scene(raw)
            with Image.open(io.BytesIO(raw)) as image:
                payload = payload_for(image.convert('RGB'), detected['candidates'])
            request = urllib.request.Request(url, data=json.dumps(payload).encode(), headers={
                'Content-Type':'application/json', 'X-Scene-Protocol':'3',
            })
            with urllib.request.urlopen(request, timeout=15) as response:
                result = json.load(response)
            self.assertTrue(result['ok'])
            self.assertEqual(result['matched'], 2)
            self.assertEqual({r['card']['id'] for r in result['results'] if r.get('ok')}, SCENES[name])
            self.assertGreaterEqual(result['request_ms'], result['timings']['total_ms'])
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=5)
            server.release_scene()


if __name__ == '__main__':
    unittest.main(verbosity=2)
