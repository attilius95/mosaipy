// lock first: before App and any mini app (see src/lock.ts).
import "./src/lock";
import { registerRootComponent } from "expo";
import App from "./src/App";

registerRootComponent(App);
