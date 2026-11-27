import os

# Report modules read the owner's timezone at import time. Pin it so results don't depend on
# the developer's .env or the machine's zone. The fixtures use Melbourne dates, including
# daylight saving. test_report_timezone.py passes its own environment explicitly.
os.environ["GARMIN_TIMEZONE"] = "Australia/Melbourne"
