import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BreadcrumbMenu } from "./BreadcrumbMenu";

describe("BreadcrumbMenu", () => {
  const items = [
    {
      value: "/Users/demo/src/payments-api",
      label: "payments-api",
      description: "~/src/payments-api",
    },
    { value: "/Users/demo/src/web-app", label: "web-app", description: "~/src/web-app" },
  ];

  it("opens menu, shows section/items/check state, selects item, and triggers footer action", () => {
    const onSelect = vi.fn();
    const onFooter = vi.fn();

    render(
      <BreadcrumbMenu
        label="payments-api"
        ariaLabel="Switch repository"
        sectionLabel="Repositories"
        items={items}
        selectedValue="/Users/demo/src/payments-api"
        onSelect={onSelect}
        footerAction={{ label: "Open repository…", onClick: onFooter }}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Switch repository" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.click(trigger);

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(screen.getByText("Repositories")).toBeInTheDocument();

    const radios = screen.getAllByRole("menuitemradio");
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    expect(radios[1]).toHaveAttribute("aria-checked", "false");

    fireEvent.click(radios[1]);
    expect(onSelect).toHaveBeenCalledWith("/Users/demo/src/web-app");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "Open repository…" }));
    expect(onFooter).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("supports ArrowDown/ArrowUp navigation, Escape returning focus to trigger, and outside pointerdown dismiss", () => {
    render(
      <div>
        <BreadcrumbMenu
          label="main"
          ariaLabel="Switch git worktree"
          sectionLabel="Worktrees"
          items={items}
          selectedValue="/Users/demo/src/payments-api"
          onSelect={vi.fn()}
          footerAction={{ label: "New worktree…", onClick: vi.fn() }}
        />
        <button type="button">Outside</button>
      </div>,
    );

    const trigger = screen.getByRole("button", { name: "Switch git worktree" });
    trigger.focus();

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const radios = screen.getAllByRole("menuitemradio");
    expect(document.activeElement).toBe(radios[0]);

    fireEvent.keyDown(radios[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(radios[1]);

    fireEvent.keyDown(radios[1], { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "New worktree…" }));

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowUp" });
    expect(document.activeElement).toBe(radios[1]);

    fireEvent.keyDown(radios[1], { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Outside" }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});
