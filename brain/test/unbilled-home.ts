import { Home } from "../src/index.ts";

export class UnbilledHome extends Home {
  protected override get workBilling() { return undefined; }
}
