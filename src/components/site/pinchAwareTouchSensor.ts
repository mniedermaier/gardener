import { TouchSensor, type SensorProps, type TouchSensorOptions } from "@dnd-kit/core";

type TouchSensorProps = SensorProps<TouchSensorOptions>;

/**
 * dnd-kit's TouchSensor, plus: a second finger while the long-press is still
 * pending (the 180 ms delay) cancels the pending drag, so the gesture becomes
 * a pinch of the map (docs/design/property-map.md §6.3). A second finger after
 * the drag activated is ignored: the drag wins.
 *
 * It touches no private member except one call, `handleCancel()`, which
 * dnd-kit 6.3 types `private` (guarded by a test that fails when an upgrade
 * renames it). The public `onStart`, `onEnd` and `onCancel` callbacks are
 * wrapped before `super` so the extra `touchstart` listener is removed on
 * activation, end and cancel; `detach` is not overridden.
 */
export class PinchAwareTouchSensor extends TouchSensor {
  constructor(props: TouchSensorProps) {
    // `this` does not exist before super(), so the remover is bound through a box.
    const box = { done: false, remove: () => { box.done = true; } };
    const wrap = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => {
      box.remove();
      fn(...args);
    };
    super({ ...props, onStart: wrap(props.onStart), onEnd: wrap(props.onEnd), onCancel: wrap(props.onCancel) });
    // Activated (or ended) inside super() already, e.g. without a delay constraint: nothing to watch.
    if (box.done) return;

    const doc = (props.event.target as Node | null)?.ownerDocument ?? document;
    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length > 1) {
        // @ts-expect-error -- dnd-kit 6.3 declares handleCancel private; it detaches and calls onCancel.
        this.handleCancel();
      }
    };
    box.remove = () => {
      if (box.done) return;
      box.done = true;
      doc.removeEventListener("touchstart", onTouchStart, { capture: true });
    };
    doc.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
  }
}
