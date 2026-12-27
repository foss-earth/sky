import type { DialFrame, DialHandle, DialOptions, SkyDateTimeUiPorts } from "./ports.js";

export interface CommandedDialFrame extends Omit<DialFrame, "ring"> {
  /** Last value actually presented. Omit when unavailable. */
  inUse?: { turn: number; valueText: string } | null;
}

export interface CommandedDialHandle extends Omit<DialHandle, "render"> {
  render(frame: CommandedDialFrame): void;
}

/**
 * A cyclic counterpart to TrackFrame.inUse. The interactive thumb always
 * belongs to the command. A passive I-beam, using the shared track marker,
 * follows the value the host has presented and disappears on convergence.
 */
export function createCommandedDial(ui: Pick<SkyDateTimeUiPorts, "createDial">, options: DialOptions): CommandedDialHandle {
  const dial = ui.createDial(options);
  const document = options.centre.ownerDocument;
  const hand = document.createElement("div");
  hand.className = "foss-earth-dial__actual";
  hand.setAttribute("aria-hidden", "true");
  hand.hidden = true;
  const marker = document.createElement("span");
  marker.className = "foss-earth-track__in-use";
  hand.append(marker);
  dial.element.append(hand);
  return {
    ...dial,
    render({ inUse, ...command }) {
      const differs = inUse && Math.abs(command.turn - inUse.turn - Math.round(command.turn - inUse.turn)) > 1e-8;
      hand.hidden = !differs;
      if (inUse && differs) {
        hand.style.transform = `rotate(${inUse.turn}turn)`;
        command.valueText = `${command.valueText} commanded, ${inUse.valueText} actual`;
      }
      dial.render(command);
    },
  };
}
