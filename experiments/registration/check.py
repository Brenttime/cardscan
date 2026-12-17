"""Score the four-card regression set. Labels are never passed into probe.py."""
import json
import statistics
import sys
from collections import Counter
from pathlib import Path

expected = Counter(['fra:251', 'slc:33', 'slc:4', 'cmm:368'])
controls = {'empty': Counter(), 'covered': Counter([None]*4), 'rotate': expected}
for key in ['pfra:251p', 'fra:251', 'slc:31', 'slc:6']:
    controls[key] = Counter([key])
seen = set()
frames = set()
times = []
wrong = []
for scene in json.loads(Path(sys.argv[1]).read_text()):
    path = Path(scene['frame'])
    rows = scene['rows']
    got = Counter(row['candidate'] for row in rows)
    if path.stem in controls:
        seen.add(path.stem)
        want = controls[path.stem]
    elif path.name.startswith('snap-') and path.name not in frames:
        frames.add(path.name)
        times.append(scene['ms'])
        want = expected
    else:
        raise ValueError(path)
    if got != want:
        wrong.append((path.name, got, want))
if wrong or seen != set(controls) or len(times) < 12:
    raise SystemExit(f'Failed scenes: {wrong}, controls={seen}, frames={len(times)}')
print('camera frames',len(times),'matching candidates',len(times)*expected.total(),
      'controls',len(seen),'warm min/median/max ms',min(times),statistics.median(times),max(times))
