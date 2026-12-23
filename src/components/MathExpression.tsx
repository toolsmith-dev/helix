import { memo, useEffect, useState } from "react";
import { getCachedLatexHtml, renderLatexToHtml } from "../utils/katexRenderer";

interface MathExpressionProps {
  source: string;
  displayMode: boolean;
}

const MathExpression = memo(function MathExpression({
  source,
  displayMode,
}: MathExpressionProps) {
  const [html, setHtml] = useState<string | null>(() =>
    getCachedLatexHtml(source, displayMode),
  );

  useEffect(() => {
    const cached = getCachedLatexHtml(source, displayMode);
    if (cached !== null) {
      setHtml(cached);
      return;
    }

    let cancelled = false;
    renderLatexToHtml(source, displayMode)
      .then((rendered) => {
        if (!cancelled) setHtml(rendered);
      })
      .catch(() => {
        if (!cancelled) setHtml(null);
      });

    return () => {
      cancelled = true;
    };
  }, [source, displayMode]);

  if (displayMode) {
    if (html) {
      return (
        <div
          data-testid="katex-block"
          data-math-source={source}
          data-math-display="block"
          className="helix-math-block my-2 overflow-x-auto overflow-y-hidden py-1 text-center"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      );
    }
    return (
      <div
        data-testid="katex-block-fallback"
        data-math-source={source}
        data-math-display="block"
        className="helix-math-block my-2 overflow-x-auto rounded-md bg-muted/40 px-3 py-2 text-center font-mono text-xs text-foreground/90"
      >
        {source}
      </div>
    );
  }

  if (html) {
    return (
      <span
        data-testid="katex-inline"
        data-math-source={source}
        data-math-display="inline"
        className="helix-math-inline"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  }

  return (
    <span
      data-testid="katex-inline-fallback"
      data-math-source={source}
      data-math-display="inline"
      className="helix-math-inline font-mono text-xs text-foreground/90"
    >
      {source}
    </span>
  );
});

export default MathExpression;
