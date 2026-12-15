import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Check, ChevronsUpDown } from "lucide-react";

export interface BreadcrumbMenuItem {
  value: string;
  label: string;
  description?: string;
}

export interface BreadcrumbMenuFooterAction {
  label: string;
  icon?: ReactNode;
  onClick: () => void;
}

export interface BreadcrumbMenuProps {
  label: string;
  ariaLabel: string;
  leadingIcon?: ReactNode;
  sectionLabel?: string;
  items: BreadcrumbMenuItem[];
  selectedValue: string;
  onSelect: (value: string) => void;
  footerAction?: BreadcrumbMenuFooterAction;
}

/**
 * Vercel Geist-style breadcrumb switcher trigger with an accessible popover menu.
 */
export function BreadcrumbMenu({
  label,
  ariaLabel,
  leadingIcon,
  sectionLabel,
  items,
  selectedValue,
  onSelect,
  footerAction,
}: BreadcrumbMenuProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const pendingFocusRef = useRef<"selected" | "last" | null>(null);
  const menuId = useId();

  const getFocusableItems = useCallback(
    (): HTMLButtonElement[] =>
      Array.from(
        menuRef.current?.querySelectorAll<HTMLButtonElement>(
          '[role="menuitemradio"], [role="menuitem"]',
        ) ?? [],
      ),
    [],
  );

  useEffect(() => {
    if (!open) return;

    const pending = pendingFocusRef.current;
    pendingFocusRef.current = null;
    if (pending) {
      const menuItems = getFocusableItems();
      if (menuItems.length > 0) {
        if (pending === "last") {
          menuItems[menuItems.length - 1]?.focus();
        } else {
          const selectedEl = menuItems.find((el) => el.getAttribute("aria-checked") === "true");
          (selectedEl ?? menuItems[0])?.focus();
        }
      }
    }

    const handlePointerDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };

    const handleDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleDocumentKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleDocumentKeyDown);
    };
  }, [open, getFocusableItems]);

  const handleContainerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        pendingFocusRef.current = event.key === "ArrowUp" ? "last" : "selected";
        setOpen(true);
      }
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }

    if (event.key === "Tab") {
      setOpen(false);
      return;
    }

    const menuItems = getFocusableItems();
    if (menuItems.length === 0) return;

    const activeIdx = menuItems.findIndex((el) => el === document.activeElement);

    if (event.key === "ArrowDown") {
      event.preventDefault();
      const nextIdx = activeIdx === -1 ? 0 : (activeIdx + 1) % menuItems.length;
      menuItems[nextIdx]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const prevIdx =
        activeIdx === -1
          ? menuItems.length - 1
          : (activeIdx - 1 + menuItems.length) % menuItems.length;
      menuItems[prevIdx]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      menuItems[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      menuItems[menuItems.length - 1]?.focus();
    }
  };

  return (
    <div ref={containerRef} className="breadcrumb-menu" onKeyDown={handleContainerKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className={`breadcrumb-trigger ${open ? "is-open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={ariaLabel}
        onClick={() => setOpen((prev) => !prev)}
      >
        {leadingIcon && (
          <span className="breadcrumb-leading-icon" aria-hidden="true">
            {leadingIcon}
          </span>
        )}
        <span className="breadcrumb-label">{label}</span>
        <ChevronsUpDown size={13} aria-hidden="true" className="breadcrumb-chevron" />
      </button>

      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          className="breadcrumb-popover"
          aria-label={ariaLabel}
        >
          {sectionLabel && <div className="breadcrumb-popover-header">{sectionLabel}</div>}

          <div className="breadcrumb-popover-list">
            {items.map((item) => {
              const isSelected = item.value === selectedValue;
              return (
                <button
                  key={item.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isSelected}
                  className={`breadcrumb-popover-item ${isSelected ? "is-selected" : ""}`}
                  onClick={() => {
                    onSelect(item.value);
                    setOpen(false);
                    triggerRef.current?.focus();
                  }}
                >
                  <span className="breadcrumb-popover-item-text">
                    <span className="breadcrumb-popover-item-label">{item.label}</span>
                    {item.description && (
                      <span className="breadcrumb-popover-item-desc">{item.description}</span>
                    )}
                  </span>
                  {isSelected && (
                    <Check size={13} aria-hidden="true" className="breadcrumb-popover-check" />
                  )}
                </button>
              );
            })}
          </div>

          {footerAction && (
            <div className="breadcrumb-popover-footer">
              <button
                type="button"
                role="menuitem"
                className="breadcrumb-popover-action"
                onClick={() => {
                  setOpen(false);
                  footerAction.onClick();
                }}
              >
                {footerAction.icon && (
                  <span className="breadcrumb-popover-action-icon" aria-hidden="true">
                    {footerAction.icon}
                  </span>
                )}
                <span>{footerAction.label}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
