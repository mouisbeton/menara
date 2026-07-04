import Instruments from "./Instruments";
import CameraPanel from "./CameraPanel";
import ControlPanel from "./ControlPanel";
import BehaviorPanel from "./BehaviorPanel";

// Single-screen monitor-and-control view, no scrolling. Big instruments up top
// (the primary monitor), a flexible camera that takes remaining height, and
// compact control + behavior below.
export default function FlyPanel() {
  return (
    <div className="fly">
      <Instruments />
      <div className="fly-camera">
        <CameraPanel compact />
      </div>
      <ControlPanel compact />
      <BehaviorPanel compact />
    </div>
  );
}
