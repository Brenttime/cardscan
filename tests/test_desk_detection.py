"""Regression for the mixed wood/playmat scenes reported by the user.

Count is not enough: every annotated physical card must receive a distinct
proposal containing its centre, rather than replacing a missing card with an
extra proposal on the camera stand or on an internal artwork panel.
"""
from pathlib import Path
import sys
import unittest
import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import server

# Independent, manually checked card-centre annotations in source pixels.
CARDS = {
    'Batterbone': (705, 270),
    'Bonehoard': (812, 833),
    'Dowsing Device': (1155, 780),
    'Gloin': (1490, 805),
    'Diamond Pick-Axe': (1795, 1100),
    'Sentinel Sarah Lyons': (1135, 1230),
    'Squall Leonhart': (1450, 1250),
}


class DeskDetectionTests(unittest.TestCase):
    def assert_scene(self, fixture, centres):
        data = (ROOT/'tests/fixtures'/fixture).read_bytes()
        self.assert_detections(data, centres)

    def assert_detections(self, data, centres):
        result = server.detect_uploaded_scene(data)
        self.assertTrue(result['ok'])
        candidates = result['candidates']
        self.assertEqual(len(candidates), len(centres), candidates)
        assigned = set()
        for name, point in centres.items():
            hits = []
            for index, candidate in enumerate(candidates):
                x,y,w,h = candidate['box']
                quad = candidate.get('quad') or [[x,y],[x+w,y],[x+w,y+h],[x,y+h]]
                if server.cv2.pointPolygonTest(np.asarray(quad, dtype=np.float32), point, False) >= 0:
                    hits.append(index)
            self.assertEqual(len(hits), 1, (name, hits, candidates))
            self.assertNotIn(hits[0], assigned, 'One oversized proposal covers two separate cards')
            assigned.add(hits[0])
            self.assertTrue(candidates[hits[0]]['eligible'], name)
        self.assertEqual(len(assigned), len(candidates))

    def test_original_seven_card_desk(self):
        self.assert_scene('seven-card-desk-review.jpg', CARDS)

    def test_clicked_scene_including_added_feast(self):
        self.assert_scene('desk-scene-with-feast.jpg', {**CARDS, 'Feast of Succession': (830, 1310)})

    def test_darker_and_smaller_scenes(self):
        import io
        from PIL import Image, ImageEnhance
        centres = {**CARDS, 'Feast of Succession': (830, 1310)}
        with Image.open(ROOT/'tests/fixtures/desk-scene-with-feast.jpg') as original:
            for scale, exposure in ((1.0, 0.8), (0.75, 1.0), (0.625, 1.0)):
                with self.subTest(scale=scale, exposure=exposure):
                    image = ImageEnhance.Brightness(original.convert('RGB')).enhance(exposure)
                    image = image.resize((round(image.width*scale), round(image.height*scale)), Image.Resampling.LANCZOS)
                    data = io.BytesIO(); image.save(data, 'JPEG', quality=92)
                    scaled = {name: (x*scale,y*scale) for name,(x,y) in centres.items()}
                    self.assert_detections(data.getvalue(), scaled)

    def test_uniform_frame_is_not_a_card(self):
        import io
        from PIL import Image
        for level in (0, 127, 255):
            data = io.BytesIO()
            Image.new('RGB', (1280,720), (level,level,level)).save(data,'JPEG')
            self.assertEqual(server.detect_uploaded_scene(data.getvalue())['candidates'], [])


if __name__ == '__main__':
    unittest.main(verbosity=2)
