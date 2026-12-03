const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;

function localDateTime(date) {
  const pad = value => String(value).padStart(2, '0');
  return {
    date: [date.getFullYear(), pad(date.getMonth()+1), pad(date.getDate())].join('-'),
    time: pad(date.getHours())+':'+pad(date.getMinutes())
  };
}

export function dateForPreset(preset, now = new Date()) {
  if (preset === 'none') return '';
  const date = new Date(now);
  if (preset === 'tomorrow') date.setDate(date.getDate()+1);
  return localDateTime(date).date;
}

export function splitDue(due) {
  if (!due) return {date:'',time:''};
  return datePattern.test(due) ? {date:due,time:''} : localDateTime(new Date(due));
}

export function dueSortKey(due) {
  if (!due) return '9999';
  const {date,time}=splitDue(due);
  return date+'T'+(time||'24:00');
}

export function composeDue(date, time, previous = '') {
  if (!date) return '';
  const validated = new Date(date+'T00:00:00Z');
  if (!datePattern.test(date) || !Number.isFinite(+validated) || validated.toISOString().slice(0,10) !== date)
    throw new RangeError('Invalid deadline date');
  const old = splitDue(previous);
  if (date === old.date && time === old.time) return previous;
  if (!time) return date;
  if (!timePattern.test(time)) throw new RangeError('Invalid deadline time');
  const stamp = new Date(date+'T'+time);
  if (localDateTime(stamp).time !== time) throw new RangeError('Unrepresentable local time');
  return stamp.toISOString();
}
