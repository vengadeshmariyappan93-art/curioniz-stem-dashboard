/* Workshop lock screen: student passcode unlock and staff sign in. */

const errorBox = document.getElementById('lock-error');
const passcodeForm = document.getElementById('lock-passcode-form');
const passcodeInput = document.getElementById('lock-passcode');
const passcodeSubmit = document.getElementById('lock-passcode-submit');
const staffForm = document.getElementById('lock-staff-form');
const staffPassword = document.getElementById('lock-staff-password');
const staffSubmit = document.getElementById('lock-staff-submit');

function showError(message) {
  if (!errorBox) return;
  errorBox.textContent = message || '';
  errorBox.hidden = !message;
}

function setButtonBusy(button, busy, busyLabel) {
  if (!button) return;
  if (busy) {
    if (!button.dataset.label) button.dataset.label = button.textContent;
    button.disabled = true;
    button.textContent = busyLabel;
  } else {
    button.disabled = false;
    if (button.dataset.label) {
      button.textContent = button.dataset.label;
      delete button.dataset.label;
    }
  }
}

async function postJson(url, payload) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  let data = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    throw new Error((data && data.error) || `Request failed with HTTP ${response.status}.`);
  }
  return data || {};
}

if (passcodeForm) {
  passcodeForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const passcode = passcodeInput ? passcodeInput.value.trim() : '';
    if (!passcode) {
      showError('Enter the temporary workshop passcode.');
      if (passcodeInput) passcodeInput.focus();
      return;
    }

    showError('');
    setButtonBusy(passcodeSubmit, true, 'Unlocking...');
    try {
      await postJson('/api/workshop/unlock', { passcode });
      window.location.replace('/');
    } catch (error) {
      showError(error.message || 'The workshop passcode could not be checked.');
      setButtonBusy(passcodeSubmit, false);
      if (passcodeInput) {
        passcodeInput.focus();
        passcodeInput.select();
      }
    }
  });
}

if (staffForm) {
  staffForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const password = staffPassword ? staffPassword.value : '';

    showError('');
    setButtonBusy(staffSubmit, true, 'Signing in...');
    try {
      await postJson('/api/staff/signin', { password });
      window.location.replace('/');
    } catch (error) {
      showError(error.message || 'Staff sign-in failed.');
      setButtonBusy(staffSubmit, false);
      if (staffPassword) {
        staffPassword.focus();
        staffPassword.select();
      }
    }
  });
}
