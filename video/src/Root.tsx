import { Composition } from "remotion";
import { Walkthrough } from "./Walkthrough";

export const RemotionRoot = () => (
  <Composition
    id="Walkthrough"
    component={Walkthrough}
    durationInFrames={1600}
    fps={30}
    width={1600}
    height={1000}
  />
);
