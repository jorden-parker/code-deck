import type { ElementComment } from "../types";

export function buildInspectorScript(nonce: string): string {
  const safeNonce = JSON.stringify(nonce).replace(/</g, "\\u003c");

  return `<script data-codedeck-inspector="1">
(function () {
  if (window.__codeDeckInspectorLoaded) return;
  window.__codeDeckInspectorLoaded = true;

  var NONCE = ${safeNonce};
  var pickerActive = false;
  var pins = [];
  var highlightedSelector = null;
  var hoveredEl = null;
  var rafId = 0;

  var rootOverlay = null;
  var hoverBox = null;
  var hoverLabel = null;
  var highlightBox = null;
  var pinsLayer = null;

  function escIdent(value) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(value);
    }
    return String(value).replace(/([^a-zA-Z0-9_-])/g, "\\\\$1");
  }

  function escAttr(value) {
    return String(value).replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"');
  }

  function isInspectorUi(node) {
    if (!node || node.nodeType !== 1) return false;
    return Boolean(node.closest && node.closest("[data-codedeck-ui='1']"));
  }

  function ensureOverlay() {
    var mount = document.body || document.documentElement;
    if (!mount) return false;

    if (!rootOverlay || !rootOverlay.isConnected) {
      rootOverlay = document.createElement("div");
      rootOverlay.setAttribute("data-codedeck-ui", "1");
      rootOverlay.style.cssText =
        "position:fixed;inset:0;pointer-events:none;z-index:2147483646;margin:0;padding:0;border:0;";

      hoverBox = document.createElement("div");
      hoverBox.setAttribute("data-codedeck-ui", "1");
      hoverBox.style.cssText =
        "position:fixed;display:none;pointer-events:none;box-sizing:border-box;border:2px solid #0070f3;background:rgba(0,112,243,0.1);border-radius:3px;";

      hoverLabel = document.createElement("div");
      hoverLabel.setAttribute("data-codedeck-ui", "1");
      hoverLabel.style.cssText =
        "position:fixed;display:none;pointer-events:none;background:#111111;color:#ededed;border:1px solid #333333;border-radius:4px;padding:2px 7px;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:11px;line-height:1.4;white-space:nowrap;box-shadow:0 4px 14px rgba(0,0,0,0.4);max-width:340px;overflow:hidden;text-overflow:ellipsis;";

      highlightBox = document.createElement("div");
      highlightBox.setAttribute("data-codedeck-ui", "1");
      highlightBox.style.cssText =
        "position:fixed;display:none;pointer-events:none;box-sizing:border-box;border:2px solid #3291ff;background:rgba(50,145,255,0.14);border-radius:4px;box-shadow:0 0 0 3px rgba(50,145,255,0.22);";

      pinsLayer = document.createElement("div");
      pinsLayer.setAttribute("data-codedeck-ui", "1");
      pinsLayer.style.cssText =
        "position:fixed;inset:0;pointer-events:none;margin:0;padding:0;border:0;";

      rootOverlay.appendChild(highlightBox);
      rootOverlay.appendChild(hoverBox);
      rootOverlay.appendChild(hoverLabel);
      rootOverlay.appendChild(pinsLayer);
      mount.appendChild(rootOverlay);
    }

    return true;
  }

  function isUniqueSelector(sel) {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch (_err) {
      return false;
    }
  }

  function getElementClasses(el) {
    var raw =
      typeof el.className === "string"
        ? el.className
        : el.getAttribute
          ? el.getAttribute("class") || ""
          : "";
    return raw
      .split(/\\s+/)
      .map(function (c) {
        return c.trim();
      })
      .filter(function (c) {
        return c.length > 0 && c.length <= 48 && c.indexOf(":") === -1;
      });
  }

  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id) {
      var idSel = "#" + escIdent(el.id);
      if (isUniqueSelector(idSel)) return idSel;
    }

    var parts = [];
    var current = el;

    while (
      current &&
      current.nodeType === 1 &&
      current !== document.documentElement &&
      current !== document.body
    ) {
      var tag = current.tagName.toLowerCase();

      if (current.id) {
        var currentIdSel = "#" + escIdent(current.id);
        if (isUniqueSelector(currentIdSel)) {
          parts.unshift(currentIdSel);
          var joinedById = parts.join(" > ");
          if (isUniqueSelector(joinedById)) return joinedById;
          break;
        }
      }

      var testId = current.getAttribute ? current.getAttribute("data-testid") : null;
      var segment = tag;
      if (testId) {
        segment = tag + '[data-testid="' + escAttr(testId) + '"]';
      } else {
        var classes = getElementClasses(current).slice(0, 2);
        if (classes.length > 0) {
          segment += classes
            .map(function (c) {
              return "." + escIdent(c);
            })
            .join("");
        }
      }

      var parent = current.parentElement;
      if (parent) {
        var sameTagSiblings = [];
        for (var i = 0; i < parent.children.length; i++) {
          if (parent.children[i].tagName === current.tagName) {
            sameTagSiblings.push(parent.children[i]);
          }
        }
        if (sameTagSiblings.length > 1 && !testId) {
          var nthIndex = sameTagSiblings.indexOf(current) + 1;
          if (nthIndex > 0) {
            segment += ":nth-of-type(" + nthIndex + ")";
          }
        }
      }

      parts.unshift(segment);
      var candidate = parts.join(" > ");
      if (isUniqueSelector(candidate)) {
        return candidate;
      }

      current = current.parentElement;
    }

    return parts.join(" > ") || el.tagName.toLowerCase();
  }

  function formatTagSummary(el) {
    var tag = el.tagName.toLowerCase();
    var idPart = el.id ? "#" + el.id : "";
    var classes = getElementClasses(el).slice(0, 2);
    var classPart = classes.length > 0 ? "." + classes.join(".") : "";
    return "<" + tag + idPart + classPart + ">";
  }

  function serializeElement(el) {
    var rect = el.getBoundingClientRect();
    var cs = window.getComputedStyle(el);
    var rawText = el.innerText || el.textContent || "";
    var cleanText = rawText.replace(/\\s+/g, " ").trim().slice(0, 200);
    var rawHtml = el.outerHTML || "";
    var cleanHtml = rawHtml.replace(/\\s+/g, " ").trim().slice(0, 320);
    var rawClass =
      typeof el.className === "string"
        ? el.className.trim()
        : el.getAttribute
          ? (el.getAttribute("class") || "").trim()
          : "";

    return {
      selector: buildSelector(el),
      tagName: el.tagName.toLowerCase(),
      id: el.id || "",
      className: rawClass,
      text: cleanText,
      htmlSnippet: cleanHtml,
      rect: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      styles: {
        color: cs.color || "",
        backgroundColor: cs.backgroundColor || "",
        fontSize: cs.fontSize || "",
        padding: cs.padding || "",
        display: cs.display || "",
      },
      pathname: window.location.pathname || "/",
    };
  }

  function renderHover() {
    if (!ensureOverlay()) return;
    if (!pickerActive || !hoveredEl || !hoveredEl.isConnected) {
      hoverBox.style.display = "none";
      hoverLabel.style.display = "none";
      return;
    }

    var rect = hoveredEl.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) {
      hoverBox.style.display = "none";
      hoverLabel.style.display = "none";
      return;
    }

    hoverBox.style.display = "block";
    hoverBox.style.left = rect.left + "px";
    hoverBox.style.top = rect.top + "px";
    hoverBox.style.width = rect.width + "px";
    hoverBox.style.height = rect.height + "px";

    hoverLabel.textContent =
      formatTagSummary(hoveredEl) + " " + Math.round(rect.width) + "×" + Math.round(rect.height);
    hoverLabel.style.display = "block";

    var labelHeight = 22;
    var topPos = rect.top - labelHeight - 6;
    if (topPos < 4) {
      topPos = Math.min(window.innerHeight - labelHeight - 4, rect.bottom + 6);
    }
    var leftPos = Math.max(4, Math.min(rect.left, window.innerWidth - 220));
    hoverLabel.style.top = topPos + "px";
    hoverLabel.style.left = leftPos + "px";
  }

  function renderHighlight() {
    if (!ensureOverlay()) return;
    if (!highlightedSelector) {
      highlightBox.style.display = "none";
      return;
    }

    var target = null;
    try {
      target = document.querySelector(highlightedSelector);
    } catch (_err) {
      target = null;
    }

    if (!target) {
      highlightBox.style.display = "none";
      return;
    }

    var rect = target.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) {
      highlightBox.style.display = "none";
      return;
    }

    highlightBox.style.display = "block";
    highlightBox.style.left = rect.left + "px";
    highlightBox.style.top = rect.top + "px";
    highlightBox.style.width = rect.width + "px";
    highlightBox.style.height = rect.height + "px";
  }

  function renderPins() {
    if (!ensureOverlay()) return;
    pinsLayer.innerHTML = "";
    if (!Array.isArray(pins) || pins.length === 0) return;

    for (var i = 0; i < pins.length; i++) {
      (function (pin) {
        if (!pin || typeof pin.selector !== "string") return;
        var target = null;
        try {
          target = document.querySelector(pin.selector);
        } catch (_err) {
          target = null;
        }
        if (!target) return;

        var rect = target.getBoundingClientRect();
        if (rect.width <= 0 && rect.height <= 0) return;

        var badge = document.createElement("button");
        badge.type = "button";
        badge.setAttribute("data-codedeck-ui", "1");
        badge.textContent = String(pin.index);
        badge.title = pin.comment || "Pinned comment #" + pin.index;
        badge.style.cssText =
          "position:fixed;pointer-events:auto;width:22px;height:22px;padding:0;margin:0;border-radius:999px;background:#111111;color:#ffffff;border:2px solid #ffffff;box-shadow:0 2px 8px rgba(0,0,0,0.45);font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;font-size:11px;font-weight:700;line-height:1;display:flex;align-items:center;justify-content:center;cursor:pointer;transform:translate(-50%,-50%);z-index:2147483647;";

        var pinX = Math.max(12, Math.min(window.innerWidth - 12, rect.right));
        var pinY = Math.max(12, Math.min(window.innerHeight - 12, rect.top));
        badge.style.left = pinX + "px";
        badge.style.top = pinY + "px";

        badge.addEventListener("click", function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
          window.parent.postMessage(
            { type: "codedeck:pin-clicked", nonce: NONCE, index: pin.index },
            "*",
          );
        });

        pinsLayer.appendChild(badge);
      })(pins[i]);
    }
  }

  function scheduleRender() {
    if (rafId) return;
    rafId = window.requestAnimationFrame(function () {
      rafId = 0;
      renderHover();
      renderHighlight();
      renderPins();
    });
  }

  function setPickerActive(next) {
    pickerActive = Boolean(next);
    if (document.documentElement) {
      document.documentElement.style.cursor = pickerActive ? "crosshair" : "";
    }
    if (!pickerActive) {
      hoveredEl = null;
    }
    renderHover();
  }

  document.addEventListener(
    "mousemove",
    function (ev) {
      if (!pickerActive) return;
      var target = ev.target;
      if (!target || target.nodeType !== 1 || isInspectorUi(target)) return;
      if (hoveredEl !== target) {
        hoveredEl = target;
        renderHover();
      }
    },
    true,
  );

  function blockPointerEvent(ev) {
    if (!pickerActive) return;
    if (isInspectorUi(ev.target)) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
  }

  document.addEventListener("pointerdown", blockPointerEvent, true);
  document.addEventListener("mousedown", blockPointerEvent, true);
  document.addEventListener("mouseup", blockPointerEvent, true);

  document.addEventListener(
    "click",
    function (ev) {
      if (!pickerActive) return;
      var target = ev.target;
      if (isInspectorUi(target)) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
      if (!target || target.nodeType !== 1) return;

      setPickerActive(false);
      window.parent.postMessage(
        {
          type: "codedeck:element-picked",
          nonce: NONCE,
          element: serializeElement(target),
        },
        "*",
      );
    },
    true,
  );

  document.addEventListener(
    "keydown",
    function (ev) {
      if (!pickerActive || ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
      setPickerActive(false);
      window.parent.postMessage({ type: "codedeck:picker-cancelled", nonce: NONCE }, "*");
    },
    true,
  );

  window.addEventListener(
    "message",
    function (ev) {
      var data = ev.data;
      if (!data || typeof data !== "object" || data.nonce !== NONCE) return;

      if (data.type === "codedeck:picker") {
        setPickerActive(Boolean(data.active));
      } else if (data.type === "codedeck:pins") {
        pins = Array.isArray(data.pins) ? data.pins : [];
        renderPins();
      } else if (data.type === "codedeck:highlight") {
        highlightedSelector = typeof data.selector === "string" ? data.selector : null;
        if (highlightedSelector) {
          try {
            var match = document.querySelector(highlightedSelector);
            if (match && typeof match.scrollIntoView === "function") {
              match.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
            }
          } catch (_err) {
            // Ignore invalid selector
          }
        }
        renderHighlight();
      }
    },
    false,
  );

  window.addEventListener("scroll", scheduleRender, true);
  window.addEventListener("resize", scheduleRender, false);

  if (typeof MutationObserver !== "undefined" && document.documentElement) {
    var observer = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        if (!isInspectorUi(mutations[i].target)) {
          scheduleRender();
          break;
        }
      }
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style"],
    });
  }
})();
</script>`;
}

export function injectInspectorScript(html: string, nonce: string): string {
  const script = buildInspectorScript(nonce);
  const bodyCloseMatch = /<\/body>/gi;
  let lastBodyIndex = -1;
  while (bodyCloseMatch.exec(html) !== null) {
    lastBodyIndex = bodyCloseMatch.lastIndex - "</body>".length;
  }
  if (lastBodyIndex !== -1) {
    return `${html.slice(0, lastBodyIndex)}${script}\n${html.slice(lastBodyIndex)}`;
  }

  const htmlCloseMatch = /<\/html>/gi;
  let lastHtmlIndex = -1;
  while (htmlCloseMatch.exec(html) !== null) {
    lastHtmlIndex = htmlCloseMatch.lastIndex - "</html>".length;
  }
  if (lastHtmlIndex !== -1) {
    return `${html.slice(0, lastHtmlIndex)}${script}\n${html.slice(lastHtmlIndex)}`;
  }

  return `${html}\n${script}`;
}

export function formatElementCommentsForAgent(baseUrl: string, comments: ElementComment[]): string {
  if (comments.length === 0) return "";

  const header =
    comments.length === 1
      ? `Please address this UI element feedback from the localhost preview (${baseUrl}):`
      : `Please address these ${comments.length} UI element comments from the localhost preview (${baseUrl}):`;

  const sections = comments.map((item, idx) => {
    const { element, comment } = item;
    const tagSummary = `<${element.tagName}${element.id ? `#${element.id}` : ""}>`;
    const styleParts = [
      element.styles.display ? `display: ${element.styles.display}` : "",
      element.styles.fontSize ? `font-size: ${element.styles.fontSize}` : "",
      element.styles.padding ? `padding: ${element.styles.padding}` : "",
      element.styles.color ? `color: ${element.styles.color}` : "",
      element.styles.backgroundColor ? `background: ${element.styles.backgroundColor}` : "",
    ].filter(Boolean);

    const lines = [
      `### ${idx + 1}. ${tagSummary} (${element.rect.width}×${element.rect.height}px)`,
      `- **Page:** ${baseUrl}${element.pathname && element.pathname !== "/" ? ` (path: \`${element.pathname}\`)` : ""}`,
      `- **Selector:** \`${element.selector}\``,
    ];

    if (element.text) {
      lines.push(`- **Text:** "${element.text}"`);
    }
    if (styleParts.length > 0) {
      lines.push(`- **Computed styles:** ${styleParts.join("; ")}`);
    }
    if (element.htmlSnippet) {
      lines.push(`- **HTML:** \`${element.htmlSnippet}\``);
    }
    lines.push(`- **Comment:** ${comment.trim()}`);

    return lines.join("\n");
  });

  return `${header}\n\n${sections.join("\n\n")}`;
}
