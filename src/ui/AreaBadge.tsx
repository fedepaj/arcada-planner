import { useEffect, useMemo, useRef, useState } from 'react';
import { Home } from 'lucide-react';
import { useStore } from '../store';
import { detectRooms, formatArea } from '../rooms';

/** Top-right summary: total floor area of the whole house + current floor */
export function AreaBadge() {
  const floors = useStore(s => s.floors);
  const fi = useStore(s => s.fi);

  const perFloor = useMemo(() => floors.map(f => detectRooms(f)), [floors]);
  const total = perFloor.reduce((s, rooms) => s + rooms.reduce((a, r) => a + r.area, 0), 0);
  const roomCount = perFloor.reduce((s, r) => s + r.length, 0);
  const cur = perFloor[fi] ?? [];
  const curArea = cur.reduce((a, r) => a + r.area, 0);

  // Little "pop" animation whenever the total changes
  const [pop, setPop] = useState(false);
  const prev = useRef(total);
  useEffect(() => {
    if (Math.abs(prev.current - total) > 0.005) {
      setPop(true);
      const t = setTimeout(() => setPop(false), 350);
      prev.current = total;
      return () => clearTimeout(t);
    }
  }, [total]);

  return (
    <div className="area-badge" title="Net floor area inside the walls of all closed rooms">
      <div className="ab-head"><Home size={14} /> Whole house</div>
      <div className={'ab-total' + (pop ? ' pop' : '')}>{formatArea(total)}</div>
      {roomCount === 0 ? (
        <div className="ab-sub">Close a loop of walls to measure a room</div>
      ) : (
        <div className="ab-sub">
          {roomCount} room{roomCount === 1 ? '' : 's'}
          {floors.length > 1 && <> · floor {fi}: {formatArea(curArea)}</>}
        </div>
      )}
    </div>
  );
}
