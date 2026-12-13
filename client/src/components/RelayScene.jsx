import { memo } from "react";
import { CheckCheck, Heart } from "lucide-react";
import "../styles/scene.css";

function tilt(event) {
  if (event.pointerType !== "mouse" ||
      !window.matchMedia("(prefers-reduced-motion: no-preference) and (hover: hover)").matches) return;
  const stage = event.currentTarget;
  const bounds = stage.getBoundingClientRect();
  stage.style.setProperty("--yaw", ((event.clientX - bounds.left) / bounds.width - .5) * 24 + "deg");
  stage.style.setProperty("--pitch", (.5 - (event.clientY - bounds.top) / bounds.height) * 18 + "deg");
}

function reset(event) {
  event.currentTarget.style.removeProperty("--yaw");
  event.currentTarget.style.removeProperty("--pitch");
}

function RelayScene() {
  return (
    <div className="relay-stage" aria-hidden="true" onPointerMove={tilt} onPointerLeave={reset}>
      <div className="relay-orbit">
        <i className="ring" /><i className="ring cross" />
        <div className="bubble typing"><i /><i /><i /></div>
        <div className="bubble delivered"><CheckCheck strokeWidth={3} /></div>
        <div className="bubble reaction"><Heart fill="currentColor" /></div>
        <i className="satellite" /><i className="satellite gold" />
        <i className="glint" /><i className="glint second" />
      </div>
    </div>
  );
}

export default memo(RelayScene);
