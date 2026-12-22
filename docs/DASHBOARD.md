# Dashboard tour

The dashboard reads only your saved archive. Opening it never contacts Garmin. All
screenshots use the made-up demo data (`npm --prefix cloud_dashboard run demo`).

## Overview

![Tiles for steps, resting heart rate, stress, sleep, HRV, Body Battery and breathing, each with 7- and 28-day averages](images/dashboard-overview.png)

**Last night** shows the newest sleep duration, sleep score and overnight HRV beside your
28-day averages, once your watch has synced and collection has run that morning. Below it
are yesterday's numbers, each with 7- and 28-day averages and a 7-day trend. Select a tile
to open its detail.

## Metric detail

![One month of overnight HRV, with summary numbers and a comparison with the same dates last year](images/dashboard-metric-detail.png)

Any metric over a day, week, month, year or custom range. Filter by weekday or source,
and compare with your own history.

## Explore

![Scatter plot of sleep score against overnight HRV, and average steps by weekday](images/dashboard-explore.png)

Plot two metrics against each other, on the same day or up to a week apart, and see
weekday patterns. Correlations are labelled as links, not causes.

## Activities

![Activity log with distance, duration and average heart rate for each activity](images/dashboard-activities.png)

Every recorded activity, with filters, totals and pool-swim detail.

## Coverage

![Calendar for sleep score with one missing night and today's partial day marked](images/dashboard-coverage.png)

A calendar showing which days were recorded, missing or only partly recorded for each
metric, so a gap is never mistaken for a zero.

## Day detail

<img src="images/dashboard-day-detail.png" alt="Every stored value for one date, with its source" width="50%">

Every stored value for a date, with its source and the watch's last sync.

## Phone

<img src="images/dashboard-mobile.png" alt="Dashboard overview on a phone-sized screen" width="40%">

The same dashboard on a small screen.
