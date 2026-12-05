import { last, map, max } from "lodash";
import React, { CSSProperties, FC, useMemo } from "react";
import { FaArrowLeft, FaArrowRight, FaUndo } from "react-icons/fa";

import { FIELDS_META } from "../lib/consts";
import { Aggregations, CustomFieldTypes, FieldID, FiltersType, RichWork } from "../lib/types";
import "./Filters.css";

const FILTER_COLUMNS: FieldID[][][] = [
  [["refs"], ["fields", "subfields"], ["keywords", "topics"], ["sources"]],
  [["records"], ["authors", "institutions", "countries"], ["funders"], ["years"]],
];

const Filters: FC<{
  filters: FiltersType;
  setFilters: (f: FiltersType) => void;
  aggregations: Aggregations;
  works: RichWork[];
  customFields: CustomFieldTypes;
  onSubmit(filters: FiltersType): void;
  onGoBack: () => void;
}> = ({ filters, setFilters, aggregations, works, customFields, onSubmit, onGoBack }) => {
  const customFieldList = useMemo(
    () => map(customFields, (_type, field) => field).filter((field) => !!aggregations.custom[field]),
    [customFields, aggregations],
  );

  const maxCountChars = useMemo(() => {
    let maxDigits = 1;
    const allAggs = [...Object.values(aggregations.openAlex), ...Object.values(aggregations.custom)];
    for (const agg of allAggs) {
      const m = max(agg.values.map((v) => v.count)) || 0;
      const digits = String(m).length;
      if (digits > maxDigits) maxDigits = digits;
    }
    return maxDigits;
  }, [aggregations]);

  const renderFieldSlider = (field: string, type: "openAlex" | "custom") => {
    const label = type === "openAlex" ? FIELDS_META[field as FieldID].label : `"${field}"`;
    const agg = aggregations[type][field];
    if (!agg) return null;

    const maxValue = last(agg.values)?.lowerBound || 0;
    const value = filters[type][field] ?? maxValue + 1;
    const aggValue = agg.values.find((agg) => agg.lowerBound >= value);
    const maxCount = max(agg.values.map((v) => v.count));
    const count = aggValue ? aggValue.count : 0;

    let inputMax = maxValue;
    if (type === "openAlex" && field === "records") inputMax++;

    const sliderValue = maxValue + 1 - value;
    const sliderPercent = inputMax > 0 ? Math.min(100, Math.max(0, (sliderValue / inputMax) * 100)) : 0;

    const updateSliderValue = (nextSliderValue: number) => {
      const clamped = Math.min(inputMax, Math.max(0, nextSliderValue));
      setFilters({
        ...filters,
        [type]: {
          ...filters[type],
          [field]: maxValue + 1 - clamped,
        },
      });
    };

    const intro = field === "records" ? "with at least" : "occurring in at least";
    const unity = field === "records" ? "citation" : "record";

    return (
      <div key={`${type}::${field}`} className="filter-item" data-type={type} data-field={field}>
        <div>
          Keep the <strong>{count}</strong> <strong className="hg">{label.toLowerCase()}</strong> {intro}{" "}
          <strong>{value}</strong> {unity}
          {value > 1 ? "s" : ""}
        </div>
        <div className="slider-row">
          <span className="slider-bound slider-min">0</span>
          <button
            type="button"
            className="slider-step-btn"
            disabled={sliderValue <= 0}
            aria-label={`Move ${label.toLowerCase()} slider one step left`}
            title="One step left"
            onClick={() => updateSliderValue(sliderValue - 1)}
          >
            <FaArrowLeft />
          </button>
          <input
            list={field + "-tickmarks"}
            type="range"
            name="vol"
            min={0}
            max={inputMax}
            value={sliderValue}
            style={{ "--slider-percent": `${sliderPercent}%` } as CSSProperties}
            onChange={(e) => updateSliderValue(+e.target.value)}
          />
          <button
            type="button"
            className="slider-step-btn"
            disabled={sliderValue >= inputMax}
            aria-label={`Move ${label.toLowerCase()} slider one step right`}
            title="One step right"
            onClick={() => updateSliderValue(sliderValue + 1)}
          >
            <FaArrowRight />
          </button>
          <span className="slider-bound slider-max">{maxCount}</span>
        </div>
      </div>
    );
  };

  return (
    <section className="Filters c" style={{ "--slider-max-width": `${maxCountChars + 0.5}ch` } as CSSProperties}>
      <div className="actions">
        <button className="btn right" onClick={onGoBack}>
          <FaUndo /> Go back to <strong>upload CSV files</strong>
        </button>
      </div>
      <h2>
        <span className="hg">Filters</span>
      </h2>
      <p>
        Use the sliders to chose how many nodes of each type should be included in your network based on the number of
        records in which they appears. It is strongly recommended NOT to include the references occurring in one record
        only.
      </p>
      <p>
        <br />
        <i>Your data-set contains {works.length} articles.</i>
      </p>

      <br />

      <div className="fields">
        {FILTER_COLUMNS.map((columnGroups, colIndex) => {
          const visibleGroups = columnGroups
            .map((group) => group.filter((field) => !!aggregations.openAlex[field]))
            .filter((group) => group.length > 0);

          return (
            <div key={colIndex} className="fields-column">
              {visibleGroups.map((group) => (
                <div key={group.join("-")} className="filter-group">
                  {group.map((field) => renderFieldSlider(field, "openAlex"))}
                </div>
              ))}
            </div>
          );
        })}
      </div>

      {customFieldList.length > 0 && (
        <div className="custom-fields">{customFieldList.map((field) => renderFieldSlider(field, "custom"))}</div>
      )}

      <br />

      <div className="center">
        <button className="btn primary" onClick={() => onSubmit(filters)}>
          Filter and visualise
        </button>
      </div>
    </section>
  );
};

export default Filters;
