import { lineChanges, rowStatus, type ToolRunRow } from "../tool-run-summary";
import { DetailSection, DiffBlock, LineCounts, OutputBlock, PathLine, type DetailLayout } from "./blocks";
import { GenericDetails } from "./GenericDetails";
import { editArgs, editReplacements, formatPayload, lineDiff } from "./parse";
import { RawArguments } from "./ValueViews";

/** An edit as the change(s) it made: the file, then each old text against its
 *  new text as a diff, rather than two blocks to compare by eye. A success's
 *  result is the path again and a count, so only the count is kept, and only
 *  when it says something: how many places "every occurrence" was. */
export function EditDetails({ row, layout }: { row: ToolRunRow; layout: DetailLayout }) {
  const { call, result } = row;
  const args = editArgs(call.args);
  if (!args) return <GenericDetails row={row} layout={layout} />;
  const replacements = editReplacements(result?.result, args.path);
  const failed = rowStatus(row) === "error";
  const multiple = args.edits.length > 1;
  const first = args.edits[0]!;
  const hasReplaceAll = args.edits.some((item) => item.replaceAll === true);

  return (
    <>
      <DetailSection label="File" copyText={args.path}>
        <PathLine path={args.path} />
      </DetailSection>
      <DetailSection
        label={multiple ? `Changes (${args.edits.length})` : "Change"}
        copyText={multiple ? args.edits.map((item) => item.newString).join("\n\n") : first.newString}
        actions={<LineCounts changes={lineChanges(row)} />}
      >
        {multiple ? (
          <div data-slot="edit-batch" className="space-y-2">
            {args.edits.map((item, idx) => (
              <div key={idx} data-slot="edit-hunk">
                <div className="mb-1 flex items-center justify-between gap-2 text-2xs text-faint">
                  <span>{`Edit ${idx + 1} of ${args.edits.length}`}</span>
                  {item.replaceAll === true && (
                    <span data-slot="edit-replace-all">Every occurrence</span>
                  )}
                </div>
                <DiffBlock lines={lineDiff(item.oldString, item.newString).lines} />
              </div>
            ))}
            {hasReplaceAll && replacements !== null && (
              <div data-slot="edit-total-replacements" className="text-2xs text-faint">
                {`${replacements} ${replacements === 1 ? "place" : "places"} replaced in total`}
              </div>
            )}
          </div>
        ) : (
          <>
            <DiffBlock lines={lineDiff(first.oldString, first.newString).lines} />
            {first.replaceAll === true && (
              <div data-slot="edit-replace-all" className="mt-1 text-2xs text-faint">
                {replacements === null ? "Every occurrence" : `Every occurrence · ${replacements} ${replacements === 1 ? "place" : "places"}`}
              </div>
            )}
          </>
        )}
      </DetailSection>
      {result?.isError ? (
        <OutputBlock label="Error" text={result.error ?? "(no error message)"} tone="red" layout={layout} />
      ) : result && replacements === null && (
        // Not the success text this view drops: shown whole, whatever it is.
        <OutputBlock label={failed ? "Error" : "Output"} text={formatPayload(result.result)} tone={failed ? "red" : "plain"} layout={layout} />
      )}
      <RawArguments args={call.args} />
    </>
  );
}
